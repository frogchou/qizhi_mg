import importlib.util
import os
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[1]/"src/native-managed-launcher.py"
spec = importlib.util.spec_from_file_location("managed_launcher", source)
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class ManagedLauncherTest(unittest.TestCase):
    def test_service_has_a_fixed_command_and_sandbox(self):
        user = SimpleNamespace(pw_uid=1000,pw_gid=1000)
        with patch.object(Path, "read_text", return_value="0::/system.slice/qizhi-native-fcc@1-peer.service"):
            args = launcher.service_args(Path("/run/qizhi-native-fcc/job-test"),"qizhi-codex-test.service",
                                         user,Path("/opt/vendor"),Path("/usr/bin/node"))
        self.assertEqual(args[-3:], ["--","/usr/local/bin/node","/entry.cjs"])
        for prop in ["PrivateUsers=yes","PrivatePIDs=yes","ProtectSystem=strict","NoNewPrivileges=yes",
                     "CapabilityBoundingSet=","ProtectProc=invisible","ExitType=cgroup","KillMode=control-group",
                     "BindsTo=qizhi-native-fcc@1-peer.service","User=1000"]:
            self.assertIn(prop,args)
        mounts=next(arg for arg in args if arg.startswith("BindReadOnlyPaths="))
        self.assertIn("work/inputs:/work/inputs",mounts)
        self.assertIn("work/.agents:/work/.agents",mounts)
        self.assertNotIn("/home/fcc", " ".join(args))

    def test_cleanup_refuses_to_unmount_a_foreign_filesystem(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            state=root/"state"
            state.write_text("mg-agent-test.service "+"a"*32)
            with patch.object(launcher,"control_state",return_value=state), patch.object(launcher,"trusted_path",side_effect=Path), \
                 patch.object(launcher,"private_root"), patch.object(launcher,"mount_identity",return_value="/dev/sda2 ext4"), patch.object(launcher,"admin") as actions:
                with self.assertRaisesRegex(RuntimeError,"unexpected filesystem"):
                    launcher.reap()
                actions.assert_not_called()
                self.assertTrue(state.exists())

    def test_broker_accepts_only_the_exact_system_manager_unit_cgroup(self):
        self.assertEqual(launcher.worker_unit(b"0::/system.slice/mg-self-check-abc.service\n"),"mg-self-check-abc.service")
        for path in [b"/user.slice/mg-agent-abc.service",b"/system.slice/mg-agent-abc.service/sub",b"/system.slice/other.service"]:
            with self.assertRaises(RuntimeError):launcher.worker_unit(b"0::"+path+b"\n")

if __name__ == "__main__":
    unittest.main()
