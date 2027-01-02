/** 文件快照只在临时目录操作，故意破坏清单、对象和路径结构后检查恢复结果。 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  assertExperimentPath, assertExperimentWorkspace, captureFiles, createExperimentDirectory, restoreFiles,
} from "../checkpoint-files.js";
import { banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function rejected(action: () => void) {
  try { action(); return false; } catch { return true; }
}

async function main() {
  banner("verify:checkpoint-files", "能否在独立实验目录恢复历史字节，拒绝不安全输入及损坏快照？");
  const tmp = tempWorkspace();
  const make = (name: string) => {
    const path = join(tmp.root, name);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  };
  try {
    section("A. 独立目录与版本");
    const root = make("source");
    make("source/empty");
    make("source/子目录");
    for (const skip of [".workagent", ".git", "node_modules", ".workagent-state", ".workagent-eval"]) {
      writeFileSync(join(make("source/" + skip), ".env"), "不进入文件快照");
    }
    writeFileSync(join(make("source/.atlas"), "MEMORY.md"), "分支不自动继承项目记忆");
    const script = join(root, "a.sh");
    writeFileSync(script, "echo ok\n", { mode: 0o755 });
    const data = Buffer.alloc(200_001, 0xff);
    data[0] = 0;
    writeFileSync(join(root, "子目录/raw.bin"), data);
    writeFileSync(join(root, "copy.bin"), data);
    const original = captureFiles(root);
    const same = captureFiles(root);
    writeFileSync(script, "第二版");
    const later = captureFiles(root);
    const dest = join(tmp.root, "fork");
    restoreFiles(root, original, dest);
    const store = join(root, ".workagent/checkpoint-files");
    const blobs = join(store, "blobs");
    const manifests = join(store, "manifests");
    const list = readdirSync(dest).sort();
    fact("两版清单 / 去重后对象 / 还原条目", [readdirSync(manifests).length, readdirSync(blobs).length, list]);
    // 单行反例 C1：captureFiles 把 executable 固定为 false，或从 ignored 移除 .atlas。
    verdict(original === same && original !== later && readdirSync(blobs).length === 3 &&
      list.join() === "a.sh,copy.bin,empty,子目录" && readFileSync(script, "utf8") === "第二版" &&
      readFileSync(join(dest, "a.sh"), "utf8") === "echo ok\n" && readFileSync(join(dest, "子目录/raw.bin")).equals(data) &&
      (statSync(join(dest, "a.sh")).mode & 0o777) === 0o700 && (statSync(join(dest, "copy.bin")).mode & 0o777) === 0o600 &&
      statSync(join(dest, "copy.bin")).nlink === 1 && statSync(join(dest, "empty")).isDirectory(),
    "C1 相同字节只保存一份，空目录、二进制和执行位独立还原，源目录保持新版");

    const inside = join(root, "branch");
    const alias = join(tmp.root, "alias");
    symlinkSync(dest, alias);
    const empty = make("existing-empty");
    const refuseTargets = [inside, dest, empty, join(alias, "nested")].map((path) =>
      rejected(() => restoreFiles(root, original, path)));
    // 单行反例 C2：restoreFiles 去掉源工作区包含关系判定。
    verdict(refuseTargets.every(Boolean) && !existsSync(inside) && !existsSync(join(dest, "nested")) &&
      !readdirSync(empty).length && readFileSync(join(dest, "a.sh"), "utf8") === "echo ok\n",
    "C2 已有空目录、已占用目标、源内分支及链接父目录均拒绝");

    const coarse = make("coarse");
    const file = join(coarse, "changed.txt");
    writeFileSync(file, "abc");
    const inode = statSync(file, { bigint: true }).ino;
    // 只模拟该 inode 的秒级时间戳，读写、取摘要、发布清单仍走真实文件系统。
    const stamp = BigInt(Date.now()) * 1_000_000n;
    const hooks = {
      apply(target: (...args: never[]) => unknown, receiver: unknown, args: unknown[]) {
        const info = Reflect.apply(target, receiver, args) as fs.BigIntStats | undefined;
        if (info?.ino === inode) Object.assign(info, { ctimeNs: stamp, mtimeNs: stamp });
        return info;
      },
    };
    const { lstatSync, fstatSync } = fs;
    try {
      fs.lstatSync = new Proxy<typeof lstatSync>(lstatSync, hooks);
      fs.fstatSync = new Proxy<typeof fstatSync>(fstatSync, hooks);
      syncBuiltinESMExports();
      const before = captureFiles(coarse);
      writeFileSync(file, "xyz");
      const after = captureFiles(coarse);
      // R2-18 删除 captureDigest 的近期文件判断，等长改写仍会引用原清单。
      verdict(before !== after, "R2-18 同一时间刻度内的等长覆写仍生成新清单");
    } finally {
      fs.lstatSync = lstatSync;
      fs.fstatSync = fstatSync;
      syncBuiltinESMExports();
    }

    section("B. 敏感内容与链接");
    const unsafe = make("unsafe");
    chmodSync(unsafe, 0o777);
    const account = make("account");
    const credential = join(account, ".Env.Local");
    writeFileSync(credential, "fixture");
    const deniedName = rejected(() => captureFiles(account));
    unlinkSync(credential);
    // 私钥标记跨越两次 readSync，避免只检查首块。
    writeFileSync(join(account, "普通文件"), " ".repeat(128 * 1024 - 10) + "-----BEGIN OPENSSH PRIVATE KEY-----");
    // 单行反例 C3：digestFile 去掉末尾 128 字节的跨块保留。
    verdict(deniedName && rejected(() => captureFiles(unsafe)) && rejected(() => captureFiles(account)) &&
      !readdirSync(join(account, ".workagent/checkpoint-files/manifests")).length,
    "C3 宽松权限、大小写变体凭证和跨块私钥标记均不能发布快照");

    const linked = make("linked");
    const candidate = join(linked, "entry");
    const links = [];
    for (const create of [
      () => symlinkSync(script, candidate),
      () => linkSync(script, candidate),
      () => execFileSync("mkfifo", [candidate]),
    ]) {
      create();
      links.push(rejected(() => captureFiles(linked)));
      unlinkSync(candidate);
    }
    const state = make("state/.workagent");
    linkSync(script, join(state, "runs.db"));
    const dbRejected = rejected(() => assertExperimentWorkspace(join(tmp.root, "state")));
    unlinkSync(join(state, "runs.db"));
    symlinkSync(root, join(state, "checkpoint-files"));
    // 单行反例 C4：regular 不再检查 nlink。
    verdict(links.every(Boolean) && dbRejected && rejected(() => captureFiles(join(tmp.root, "state"))) &&
      readFileSync(script, "utf8") === "第二版", "C4 软硬链接、管道、链接库及链接快照目录都被拒绝");

    section("C. 内容损坏与非法路径");
    const invalid = join(tmp.root, "invalid");
    const fake = (entries: unknown[]) => {
      const text = JSON.stringify({ version: 1, entries });
      const id = sha(text);
      writeFileSync(join(manifests, id), text);
      return id;
    };
    const forged = [
      fake([{ path: "../escape" }]), fake([{ path: "/outside" }]), fake([{ path: ".env" }]),
      fake([{ path: ".workagent" }]), fake([{ path: "dir" }, { path: "DIR" }]),
      fake([{ path: "file", hash: "../outside", executable: false }]),
    ];
    const malformed = forged.map((id) => rejected(() => restoreFiles(root, id, invalid)) && !existsSync(invalid));
    writeFileSync(join(manifests, later), readFileSync(join(manifests, original)));
    // 单行反例 C5：restoreFiles 不再核对清单内容摘要。
    verdict(malformed.every(Boolean) && rejected(() => restoreFiles(root, later, invalid)) &&
      !existsSync(invalid) && !existsSync(join(tmp.root, "escape")),
    "C5 摘要不符、越界路径、内部路径、路径冲突、非法对象 ID 均拒绝");

    const object = join(blobs, sha(data));
    writeFileSync(object, "损坏的内容");
    const damaged = join(tmp.root, "damaged");
    const corrupted = rejected(() => restoreFiles(root, original, damaged));
    fact("对象损坏 / 失败目标存在", [corrupted, existsSync(damaged)]);
    // 单行反例 C6：restoreFiles 把对象摘要比较替换为读取结果非空。
    verdict(corrupted && !existsSync(damaged) && rejected(() => captureFiles(root)) &&
      readFileSync(join(dest, "copy.bin")).equals(data) && readFileSync(object, "utf8") === "损坏的内容",
    "C6 损坏对象不可重用，失败时清理本次创建的目录，既有分支不受影响");

    section("D. 未开启采集的实验");
    const blank = join(tmp.root, "blank");
    createExperimentDirectory(root, blank);
    assertExperimentWorkspace(blank);
    assertExperimentPath(blank, ".");
    assertExperimentPath(blank, join(blank, "new/data.txt"));
    symlinkSync(make("blank/.workagent"), join(blank, "hidden"));
    linkSync(script, join(blank, "linked"));
    const paths = ["../other/file", "../source/a.sh", "hidden/runs.db", "hidden/new-file", "linked", "x/.env", "x/../.git/config"];
    // 单行反例 C7：assertExperimentPath 去掉 inside(source.path, full) 校验。
    verdict(paths.every((path) => rejected(() => assertExperimentPath(blank, path))) &&
      rejected(() => createExperimentDirectory(root, inside)) && rejected(() => createExperimentDirectory(root, blank)),
    "C7 未开启快照的实验仍拒绝路径逃逸、内部目录、链接与旧目录复用");
  } finally {
    tmp.cleanup();
  }
}

await runVerify(main);
