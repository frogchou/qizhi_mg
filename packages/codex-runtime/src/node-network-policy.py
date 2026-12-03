"""Apply egress rules to one systemd job before handing control to its runtime."""
from contextlib import ExitStack
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


NFT = "/usr/sbin/nft"
REJECT = "reject with icmpx type admin-prohibited"
SHARED_NODE_RESERVED = [
    "0.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "192.0.0.0/24", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
    "::/96", "::ffff:0:0/96", "::ffff:0:0:0/96", "fe80::/10", "fec0::/10", "ff00::/8",
]
PRIVATE_NETWORKS = tuple(ipaddress.ip_network(cidr) for cidr in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7",
))


def verify_namespace(name):
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}", name):
        raise ValueError("Invalid native network namespace name")
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as handles:
        run = os.open("/run", directory_flags)
        handles.callback(os.close, run)
        netns = os.open("netns", directory_flags, dir_fd=run)
        handles.callback(os.close, netns)
        for directory in (run, netns):
            registered = os.fstat(directory)
            if registered.st_uid != 0 or registered.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
                raise RuntimeError("Network namespace registration directory must be controlled by root")
        target = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=netns)
        handles.callback(os.close, target)
        named = os.fstat(target)
        # procfs pins a namespace-specific device/inode pair while this process is
        # alive. Matching that pair also rules out regular files and other ns types.
        current = os.stat("/proc/self/ns/net")
        if not stat.S_ISREG(named.st_mode) or not os.path.samestat(named, current):
            raise RuntimeError("Task is outside the configured network namespace")
        if os.path.samestat(current, os.stat("/proc/1/ns/net")):
            raise RuntimeError("Configured network namespace is the host network namespace")


def parse_networks(values, allow_default=False):
    if not isinstance(values, list):
        raise ValueError("Network policy requires a list of IP addresses or CIDRs")
    nets = []
    for value in values:
        if not isinstance(value, str) or "%" in value:
            raise ValueError("Invalid IP address or CIDR in network policy")
        _, separator, mask = value.partition("/")
        if separator and not (allow_default and mask == "0") and not re.fullmatch(r"[1-9][0-9]{0,2}", mask):
            raise ValueError("Invalid prefix in network policy")
        nets.append(ipaddress.ip_network(value, strict=True))
    return nets


def network_rules(table, group, nets, verdict):
    rules = []
    for version, family in [(4, "ip"), (6, "ip6")]:
        entries = [str(net) for net in ipaddress.collapse_addresses(net for net in nets if net.version == version)]
        if entries:
            rules.append(f"add rule inet {table} {group} {family} daddr {{ {', '.join(entries)} }} {verdict}")
    return rules


def addresses(table, group, values, verdict, allow_default=False):
    return network_rules(table, group, parse_networks(values, allow_default), verdict)


def host_rules(table, settings):
    if not os.path.samefile("/proc/self/ns/net", "/proc/1/ns/net"):
        raise RuntimeError("Task is outside the host network namespace")
    grants = parse_networks(settings["allow"])
    denied = parse_networks(settings["deny"])
    targets = parse_networks(settings["targets"])
    for grant in grants:
        if not any(grant.version == private.version and grant.subnet_of(private) for private in PRIVATE_NETWORKS):
            raise ValueError("Host LAN grants must be private addresses or subnets")
    rules = addresses(table, "destinations", SHARED_NODE_RESERVED, REJECT)
    if targets:
        # A listed target still has to pass the node's LAN grants below.
        rules.extend([
            f"add chain inet {table} targets",
            f"add rule inet {table} destinations jump targets",
            *network_rules(table, "targets", targets, "return"),
            f"add rule inet {table} targets {REJECT}",
        ])
    rules.extend(network_rules(table, "destinations", grants, "return"))
    rules.extend(network_rules(table, "destinations", [*PRIVATE_NETWORKS, *denied], REJECT))
    return rules


def configure_network(table, cgroup, settings):
    if not isinstance(settings, dict):
        raise ValueError("Invalid native network policy")
    keys = set(settings)
    mode = settings.get("mode")
    if mode == "inherit" and keys == {"mode", "namespace"}:
        verify_namespace(settings["namespace"])
        return
    if mode == "host" and keys == {"mode", "allow", "deny", "targets"}:
        destinations = host_rules(table, settings)
    elif mode == "allowlist" and keys in ({"mode", "allow"}, {"mode", "allow", "namespace"}):
        if "namespace" in settings:
            verify_namespace(settings["namespace"])
            reserved = []
        else:
            reserved = SHARED_NODE_RESERVED
        destinations = [
            *addresses(table, "destinations", reserved, REJECT),
            *addresses(table, "destinations", settings["allow"], "return"),
            f"add rule inet {table} destinations {REJECT}",
        ]
    elif keys == {"allow", "deny"} or (mode == "legacy" and keys == {"mode", "allow", "deny"}):
        # The original policy protocol accepts /0, for example an explicit deny-all.
        destinations = [
            *addresses(table, "destinations", settings["allow"], "return", allow_default=True),
            *addresses(table, "destinations", settings["deny"], REJECT, allow_default=True),
        ]
    else:
        raise ValueError("Invalid native network policy")

    # Match the work order's original destination before the node's gateway DNAT.
    rules = [
        f"create table inet {table}",
        f"add chain inet {table} output {{ type filter hook output priority -151; policy accept; }}",
        f"add chain inet {table} destinations",
        f'add rule inet {table} output socket cgroupv2 level 2 "{cgroup[1:]}" jump destinations',
        f"add rule inet {table} destinations fib daddr type local {REJECT}",
        *destinations,
    ]
    # nft installs the whole batch atomically. On failure no task process starts.
    subprocess.run([NFT, "-f", "-"], input="\n".join(rules) + "\n", text=True, check=True, timeout=8)


def main():
    action, unit = sys.argv[1:3]
    if not re.fullmatch(r"mg-native-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.service", unit):
        raise ValueError("Invalid native task unit")
    table = "qizhi_" + unit[10:-8].replace("-", "")
    cgroup = "/system.slice/" + unit
    if "0::" + cgroup not in Path("/proc/self/cgroup").read_text().splitlines():
        raise RuntimeError("Unexpected native task cgroup")
    if action == "clear":
        # This post-stop action also runs if initialization failed before the table existed.
        subprocess.run([NFT, "destroy", "table", "inet", table], check=True, timeout=5)
        return
    if action != "run":
        raise ValueError("Unknown action")
    configure_network(table, cgroup, json.loads(sys.argv[3]))
    os.execv(sys.argv[4], sys.argv[4:])


if __name__ == "__main__":
    main()
