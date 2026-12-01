import { execFileSync } from "node:child_process";
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

const launcherEnv = { PATH: "/usr/bin:/bin" };
const mountOptions = ["bind", "rprivate", "nodev", "nosuid"];

/** Remove verifier files after the outer PID namespace has stopped. @throws On failed cleanup. */
export function cleanVerifier(directory: string, remove = true) {
  // runc's saved PID is relative to the dead namespace, not safe to signal from the host.
  rmSync(remove ? directory : join(directory, "oci"), {
    recursive: true,
    force: true,
  });
}

/** Stage the pinned revision with coordinator-owned Git metadata. @throws On staging or invalid trusted configuration. */
export function stageVerifier(
  directory: string,
  worktree: string,
  revision: string,
  rootfs: string,
  cache?: string,
) {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (
    !uid ||
    gid === undefined ||
    !isAbsolute(rootfs) ||
    !existsSync(join(rootfs, "bin/bash")) ||
    (cache !== undefined && (!isAbsolute(cache) || !existsSync(cache)))
  )
    throw new Error(
      "OCI verifier requires a non-root coordinator and absolute rootfs/cache paths",
    );
  const checkout = join(directory, "checkout");
  const metadata = join(directory, "git");
  const cacheCopy = cache ? join(directory, "cache") : undefined;
  if (cache && cacheCopy)
    cpSync(cache, cacheCopy, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    });
  const gitEnv = {
    ...launcherEnv,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  function git(...args: string[]) {
    return execFileSync(
      "/usr/bin/git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      {
        env: gitEnv,
        encoding: "utf8",
      },
    ).trim();
  }
  function inspect(...args: string[]) {
    return git(`--git-dir=${metadata}`, `--work-tree=${checkout}`, ...args);
  }
  git("init", "-q", checkout);
  git("-C", checkout, "fetch", "-q", "--no-tags", "--", worktree, revision);
  git("-C", checkout, "checkout", "-q", "--detach", revision);
  renameSync(join(checkout, ".git"), metadata);
  mkdirSync(join(checkout, ".git"));
  const state = join(directory, "oci");
  const pidFile = join(directory, "container.pid");
  return {
    intact: () =>
      inspect("rev-parse", "HEAD") === revision &&
      !inspect("status", "--porcelain"),
    started: () => existsSync(pidFile),
    launch(command: string) {
      rmSync(pidFile, { force: true });
      const bind = (
        source: string,
        destination: string,
        access: "rw" | "ro",
      ) => ({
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
    },
  };
}
