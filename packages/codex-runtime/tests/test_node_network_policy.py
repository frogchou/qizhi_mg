import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import call, patch


helper_path = Path(__file__).resolve().parents[1] / "src" / "node-network-policy.py"
spec = importlib.util.spec_from_file_location("node_network_policy", helper_path)
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)

UNIT = "mg-native-01234567-89ab-cdef-0123-456789abcdef.service"
CGROUP = "/system.slice/" + UNIT
TABLE = "qizhi_0123456789abcdef0123456789abcdef"


class NetworkPolicyTests(unittest.TestCase):
    def configured_rules(self, settings):
        with patch.object(policy.subprocess, "run") as run:
            policy.configure_network(TABLE, CGROUP, settings)
        self.assertEqual(run.call_args.args, ([policy.NFT, "-f", "-"],))
        self.assertTrue(run.call_args.kwargs["check"])
        return run.call_args.kwargs["input"].splitlines()

    def test_legacy_allows_exception_then_denies_private_and_preserves_public(self):
        old = {"allow": ["192.168.2.252"], "deny": ["192.168.0.0/16"]}
        rules = self.configured_rules(old)
        self.assertEqual(rules, self.configured_rules({"mode": "legacy", **old}))
        self.assertIn("192.168.2.252/32 } return", rules[-2])
        self.assertIn("192.168.0.0/16 } reject", rules[-1])
        self.assertIn("0.0.0.0/0 } reject", self.configured_rules({"allow": [], "deny": ["0.0.0.0/0"]})[-1])

    def test_host_without_lan_grants_preserves_public_egress_and_rejects_private(self):
        with patch.object(os.path, "samefile", return_value=True) as identity:
            rules = self.configured_rules({"mode": "host", "allow": [], "deny": [], "targets": []})
        identity.assert_called_once_with("/proc/self/ns/net", "/proc/1/ns/net")
        self.assertIn("policy accept;", rules[1])
        self.assertIn("fib daddr type local reject", rules[4])
        self.assertIn("127.0.0.0/8", rules[5])
        self.assertIn("169.254.0.0/16", rules[5])
        self.assertFalse(any(" jump targets" in rule or " return" in rule for rule in rules))
        self.assertIn("10.0.0.0/8", rules[-2])
        self.assertIn("192.168.0.0/16", rules[-2])
        self.assertIn("fc00::/7", rules[-1])

    def test_host_target_filter_returns_only_to_node_scope(self):
        settings = {"mode": "host", "allow": ["192.168.2.0/24"], "deny": ["198.51.100.0/24"],
                    "targets": ["127.0.0.1", "192.168.2.252", "10.2.0.0/16", "fd13::12"]}
        with patch.object(os.path, "samefile", return_value=True):
            rules = self.configured_rules(settings)
        jump = rules.index(f"add rule inet {TABLE} destinations jump targets")
        self.assertTrue(any("fib daddr type local reject" in rule for rule in rules[:jump]))
        self.assertTrue(any("127.0.0.0/8" in rule and "reject" in rule for rule in rules[:jump]))
        self.assertIn("10.2.0.0/16", rules[jump + 1])
        self.assertIn("targets ip6 daddr { fd13::12/128 } return", rules[jump + 2])
        self.assertEqual(rules[jump + 3], f"add rule inet {TABLE} targets {policy.REJECT}")
        self.assertIn("destinations ip daddr { 192.168.2.0/24 } return", rules[jump + 4])
        self.assertIn("10.0.0.0/8", rules[jump + 5])
        self.assertIn("198.51.100.0/24", rules[jump + 5])
        self.assertIn("fc00::/7", rules[jump + 6])

    def test_host_policy_validation_precedes_nft_and_exec(self):
        accepted = {"mode": "host", "allow": [], "deny": [], "targets": []}
        for same, settings, error in [
            (False, accepted, RuntimeError), (True, {**accepted, "allow": ["0.0.0.0/1"]}, ValueError),
            (True, {**accepted, "targets": ["::/0"]}, ValueError),
            (True, {**accepted, "targets": None}, ValueError), (True, {**accepted, "deny": "bad"}, ValueError),
            (True, {**accepted, "namespace": "worker"}, ValueError),
        ]:
            with self.subTest(same=same, settings=settings), \
                 patch.object(os.path, "samefile", return_value=same), \
                 patch.object(sys, "argv", ["helper", "run", UNIT, json.dumps(settings), "/bin/bwrap"]), \
                 patch.object(Path, "read_text", return_value="0::" + CGROUP), \
                 patch.object(policy.subprocess, "run") as run, patch.object(os, "execv") as execute:
                with self.assertRaises(error):
                    policy.main()
                run.assert_not_called()
                execute.assert_not_called()

    def test_shared_list_protects_local_and_reserved_then_rejects_unmatched(self):
        rules = self.configured_rules({
            "mode": "allowlist", "allow": ["192.168.2.0/24", "192.168.2.252", "2001:db8::9"],
        })
        self.assertIn("hook output priority -151; policy accept;", rules[1])
        self.assertIn(f'socket cgroupv2 level 2 "{CGROUP[1:]}" jump destinations', rules[3])
        self.assertIn("fib daddr type local reject", rules[4])
        self.assertIn("169.254.0.0/16", rules[5])
        self.assertIn("127.0.0.0/8", rules[5])
        entries = rules[6].split("{ ")[1].split(" }")[0].split(", ")
        reserved_v6 = [ipaddress.IPv6Network(entry) for entry in entries]
        for required in ["::ffff:0:0/96", "fe80::/10"]:
            expected = ipaddress.IPv6Network(required)
            self.assertTrue(any(expected.subnet_of(network) for network in reserved_v6), required)
        self.assertIn("ip daddr { 192.168.2.0/24 } return", rules[-3])
        self.assertIn("ip6 daddr { 2001:db8::9/128 } return", rules[-2])
        self.assertEqual(rules[-1], f"add rule inet {TABLE} destinations {policy.REJECT}")

    def test_named_list_checks_namespace_and_applies_list_to_both_families(self):
        with patch.object(policy, "verify_namespace") as verify:
            rules = self.configured_rules({"mode": "allowlist", "namespace": "worker", "allow": []})
        verify.assert_called_once_with("worker")
        self.assertIn("fib daddr type local reject", rules[-2])
        self.assertEqual(rules[-1], f"add rule inet {TABLE} destinations {policy.REJECT}")

    def test_inherit_checks_namespace_and_executes_without_nft(self):
        policy_arg = json.dumps({"mode": "inherit", "namespace": "worker"})
        with patch.object(sys, "argv", ["helper", "run", UNIT, policy_arg, "/bin/bwrap", "--args"]), \
             patch.object(Path, "read_text", return_value="0::" + CGROUP), \
             patch.object(policy, "verify_namespace") as verify, \
             patch.object(policy.subprocess, "run") as run, patch.object(policy.os, "execv") as execute:
            policy.main()
            verify.assert_called_once_with("worker")
            run.assert_not_called()
            execute.assert_called_once_with("/bin/bwrap", ["/bin/bwrap", "--args"])

    def test_invalid_policy_never_installs_rules(self):
        cases = [
            {"mode": "inherit"}, {"mode": "inherit", "namespace": "node", "allow": []},
            {"mode": "typo", "allow": []}, {"mode": None, "allow": [], "deny": []},
            {"mode": "allowlist", "allow": ["172.16.1.1/16"]}, {"mode": "allowlist", "allow": ["*"]},
            {"mode": "allowlist", "allow": ["::/0"]}, {"mode": "allowlist", "allow": [1]},
            {"mode": "allowlist", "allow": "192.168.2.252"},
        ]
        with patch.object(policy.subprocess, "run") as run:
            for settings in cases:
                with self.subTest(settings=settings), self.assertRaises(ValueError):
                    policy.configure_network(TABLE, CGROUP, settings)
            run.assert_not_called()

    def test_failed_namespace_or_nft_prevents_exec(self):
        cases = [({"mode": "inherit", "namespace": "worker"}, RuntimeError),
                 ({"mode": "allowlist", "namespace": "worker", "allow": []}, RuntimeError),
                 ({"mode": "allowlist", "allow": []}, subprocess.CalledProcessError)]
        for settings, error in cases:
            with self.subTest(settings=settings), \
                 patch.object(sys, "argv", ["helper", "run", UNIT, json.dumps(settings), "/bin/bwrap"]), \
                 patch.object(Path, "read_text", return_value="0::" + CGROUP), \
                 patch.object(policy, "verify_namespace", side_effect=RuntimeError), \
                 patch.object(policy.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "nft")), \
                 patch.object(policy.os, "execv") as execute:
                with self.assertRaises(error):
                    policy.main()
                execute.assert_not_called()


class NamespaceTests(unittest.TestCase):
    def test_names_are_single_path_components(self):
        for name in ["", "../worker", "workers/alpha", "worker.x", "-root", "a" * 64, None]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                policy.verify_namespace(name)

    def test_registration_directories_must_be_managed_by_root(self):
        def directory(uid=0, mode=0o755):
            return os.stat_result((stat.S_IFDIR | mode, 1, 1, 1, uid, 0, 0, 0, 0, 0))

        for directories in [[directory(1000)], [directory(), directory(mode=0o775)],
                            [directory(mode=0o757)], [directory(), directory(1000)]]:
            with self.subTest(directories=directories), \
                 patch.object(os, "O_DIRECTORY", 0x10000, create=True), \
                 patch.object(os, "O_NOFOLLOW", 0x20000, create=True), \
                 patch.object(os, "open", side_effect=[10, 11]) as open_fd, \
                 patch.object(os, "fstat", side_effect=directories), patch.object(os, "close") as close:
                with self.assertRaisesRegex(RuntimeError, "controlled by root"):
                    policy.verify_namespace("worker")
                self.assertEqual(open_fd.call_count, 2)
                self.assertEqual(close.call_args_list, [call(11), call(10)])

    def test_requires_network_namespace_identity_distinct_from_pid_one(self):
        # proc namespace identity is (device, inode), not just inode or file type.
        current = os.stat_result((stat.S_IFREG, 50, 1, 0, 0, 0, 0, 0, 0, 0))
        host = os.stat_result((stat.S_IFREG, 60, 1, 0, 0, 0, 0, 0, 0, 0))
        other = os.stat_result((stat.S_IFREG, 50, 2, 0, 0, 0, 0, 0, 0, 0))
        directory = os.stat_result((stat.S_IFDIR, 50, 1, 0, 0, 0, 0, 0, 0, 0))
        for named, task, pid_one, allowed in [
            (current, current, host, True), (host, host, host, False),
            (other, current, host, False), (directory, current, host, False),
        ]:
            with self.subTest(named=named, task=task, host=pid_one), \
                 patch.object(os, "O_DIRECTORY", 0x10000, create=True), \
                 patch.object(os, "O_NOFOLLOW", 0x20000, create=True), \
                 patch.object(os, "O_NONBLOCK", 0x800, create=True), \
                 patch.object(os, "open", side_effect=[10, 11, 12]) as open_fd, \
                 patch.object(os, "fstat", side_effect=[directory, directory, named]), \
                 patch.object(os, "stat", side_effect=[task, pid_one]), patch.object(os, "close") as close:
                if allowed:
                    policy.verify_namespace("worker")
                else:
                    with self.assertRaises(RuntimeError):
                        policy.verify_namespace("worker")
                self.assertEqual(open_fd.call_args_list, [
                    call("/run", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW),
                    call("netns", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=10),
                    call("worker", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=11),
                ])
                self.assertEqual(close.call_args_list, [call(12), call(11), call(10)])

    @unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux procfs and openat")
    def test_real_files_and_symlinks_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            netns = root / "netns"
            netns.mkdir(mode=0o700)
            (netns / "file").touch()
            (netns / "link").symlink_to("/proc/self/ns/net")
            real_open = os.open
            real_fstat = os.fstat

            def open_in_fixture(path, flags, **kwargs):
                return real_open(tmp if path == "/run" else path, flags, **kwargs)

            def fixture_fstat(fd):
                info = real_fstat(fd)
                if stat.S_ISDIR(info.st_mode):
                    fields = list(info)
                    fields[stat.ST_UID] = 0  # Exercise openat even when tests run without root.
                    return os.stat_result(fields)
                return info

            with patch.object(os, "open", side_effect=open_in_fixture), patch.object(os, "fstat", side_effect=fixture_fstat):
                with self.assertRaises(RuntimeError):
                    policy.verify_namespace("file")
                with self.assertRaises(OSError):
                    policy.verify_namespace("link")
                with self.assertRaises(FileNotFoundError):
                    policy.verify_namespace("missing")


if __name__ == "__main__":
    unittest.main()
