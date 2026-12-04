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

    @unittest.skipUnless(Path("/proc/self/fdinfo").is_dir(),"Linux file descriptor mount IDs")
    def test_cleaning_removes_untrusted_symlinks_without_following_them(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            allowed, other = root/"job", root/"other"
            allowed.mkdir()
            other.mkdir()
            keep=other/"preserve"
            keep.write_text("safe")
            (allowed/"pointer").symlink_to(other,target_is_directory=True)
            fd = os.open(allowed,os.O_RDONLY|os.O_DIRECTORY)
            try:
                launcher.empty(fd)
            finally:
                os.close(fd)
            self.assertEqual(keep.read_text(),"safe")
            self.assertEqual(list(allowed.iterdir()),[])

if __name__ == "__main__":
    unittest.main()
