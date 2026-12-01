import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mountOptions = ["bind", "rprivate", "nodev", "nosuid"];

/** Coordinator-owned phase program. It takes only positional arguments, never candidate commands. */
export const verifierPhaseScript = `
set -eu
cd -- "$2"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_OPTIONAL_LOCKS=0
git() { /usr/bin/git -c core.hooksPath=/dev/null "$@"; }
inspect() { git --git-dir=git --work-tree=checkout "$@"; }
case "$1" in
  stage)
    if [[ $EUID = 0 || $5 != /* || ! -f $5/bin/bash ]]; then
      echo 'OCI verifier requires a non-root coordinator and an absolute rootfs path' >&2
      exit 1
    fi
    if [[ $# = 6 ]]; then
      if [[ $6 != /* || ! -d $6 ]]; then
        echo 'OCI verifier requires an absolute cache directory' >&2
        exit 1
      fi
      mkdir cache
      cp -a --reflink=auto -- "$6/." cache/
    fi
    git init -q checkout
    git -C checkout fetch -q --no-tags -- "$3" "$4"
    git -C checkout checkout -q --detach "$4"
    mv -- checkout/.git git
    mkdir -- checkout/.git
    ;;
  integrity)
    head=$(inspect rev-parse HEAD)
    status=$(inspect status --porcelain 2>&1) || { printf '%s\\n' "$status" >&2; exit 1; }
    if [[ $head != "$3" || -n $status ]]; then exit 2; fi
    ;;
  cleanup)
    # The namespace is gone; runc's saved PID is not a host PID.
    if [[ $3 = session ]]; then
      # Preorder traversal restores directory access without following any candidate symlinks.
      for path in checkout cache; do
        if [[ -e $path && ! -L $path ]]; then
          find -P "$path" -type d ! -perm -0700 -exec chmod u+rwx -- '{}' \\;
        fi
      done
      # Leave the ownership marker and its directory for the coordinator to retire.
      exec find -P . -mindepth 1 -maxdepth 1 ! -name supervisor -exec rm -rf -- '{}' +
    fi
    exec rm -rf -- oci
    ;;
  *) exit 1 ;;
esac`;

/** Construct an OCI launch for a staged session. @throws If launch configuration cannot be written. */
export function launchVerifier(
  directory: string,
  rootfs: string,
  cache: string | undefined,
  command: string,
) {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || gid === undefined)
    throw new Error("OCI verifier requires a non-root coordinator");
  const checkout = join(directory, "checkout");
  const metadata = join(directory, "git");
  const cacheCopy = cache ? join(directory, "cache") : undefined;
  const state = join(directory, "oci");
  const pidFile = join(directory, "container.pid");
  rmSync(pidFile, { force: true });
  const bind = (source: string, destination: string, access: "rw" | "ro") => ({
    destination,
    type: "bind",
    source,
    options: [...mountOptions, access],
  });
  writeFileSync(
    join(directory, "config.json"),
    JSON.stringify({
      ociVersion: "1.0.2",
      root: { path: rootfs, readonly: true },
      process: {
        user: { uid: 0, gid: 0 },
        cwd: "/work",
        noNewPrivileges: true,
        env: [
          "HOME=/tmp",
          "PATH=/usr/local/bin:/usr/bin:/bin",
          "GIT_OPTIONAL_LOCKS=0",
          ...(cache ? ["BUN_INSTALL_CACHE_DIR=/cache"] : []),
        ],
        args: ["/bin/bash", "--noprofile", "--norc", "-c", command],
      },
      mounts: [
        {
          destination: "/proc",
          type: "proc",
          source: "proc",
          options: ["nosuid", "noexec", "nodev"],
        },
        {
          destination: "/dev",
          type: "tmpfs",
          source: "tmpfs",
          options: ["nosuid", "mode=755"],
        },
        {
          destination: "/tmp",
          type: "tmpfs",
          source: "tmpfs",
          options: ["nodev", "nosuid", "mode=1777"],
        },
        bind(checkout, "/work", "rw"),
        bind(metadata, "/work/.git", "ro"),
        ...["hooks", "info"].map((name) => ({
          destination: `/work/.git/${name}`,
          type: "tmpfs",
          source: "tmpfs",
          options: ["nodev", "nosuid"],
        })),
        ...(cacheCopy ? [bind(cacheCopy, "/cache", "rw")] : []),
      ],
      linux: {
        uidMappings: [{ containerID: 0, hostID: uid, size: 1 }],
        gidMappings: [{ containerID: 0, hostID: gid, size: 1 }],
        namespaces: [
          "pid",
          "ipc",
          "uts",
          "mount",
          "cgroup",
          "user",
          "network",
        ].map((type) => ({ type })),
        readonlyPaths: [
          "/proc/bus",
          "/proc/fs",
          "/proc/irq",
          "/proc/sys",
          "/proc/sysrq-trigger",
        ],
        maskedPaths: ["/proc/kcore", "/proc/keys", "/proc/timer_list"],
      },
    }),
  );
  return [
    "/usr/bin/unshare",
    "--user",
    "--map-current-user",
    "--pid",
    "--fork",
    "--kill-child",
    "--mount-proc",
    "/usr/bin/runc",
    "--root",
    state,
    "run",
    "--pid-file",
    pidFile,
    "--bundle",
    directory,
    "gate",
  ];
}
