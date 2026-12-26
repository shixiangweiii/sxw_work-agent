/**
 * 私网与 localhost 拒绝（决 3 修订 2 · 护栏 2，防 SSRF）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 它防的是决 3 那条链路的**后半段**：
 *
 *   读放开 → 读到敏感内容 → 外部网页正文注入 → 诱导 fetch_url(内网地址)
 *
 * 前半段由读黑名单挡（read-guard.ts），这里挡的是「把请求打进内网」——
 * 云环境的元数据服务（169.254.169.254）、本机监听的调试端口、
 * 内网的管理面板，都是这条路上的经典目标。
 *
 * ── 【定】必须做 DNS 解析后再判，不能只看字面 ──────────────────────────
 *
 * 只判 hostname 字符串的话，`http://localtest.me/`（一个公开域名，
 * A 记录指向 127.0.0.1）会直接过关。这类「指向内网的公开域名」是
 * SSRF 绕过的标准手法之一，而且不需要攻击者控制 DNS —— 现成的就有。
 *
 * 【定】重定向终点要再判一次。见 fetch-url.ts 里的第二次调用。
 * ══════════════════════════════════════════════════════════════════════
 */

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export type UrlGuardResult = { ok: true; url: URL } | { ok: false; why: string };

/** 字面量就能判掉的主机名。判它们不需要 DNS，先便宜地过一遍。 */
const DENIED_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"]);

// 由 Node 按地址位判定，展开与压缩的写法等价，短十六进制分组也不会误中。
const deniedV6 = new BlockList();
// 特殊 IPv4 嵌入和转换前缀整体拒绝。通常的 IPv4-mapped 形式仍按其 IPv4 地址判定。
deniedV6.addSubnet("::", 96, "ipv6");
deniedV6.addSubnet("::ffff:0:0:0", 96, "ipv6");
deniedV6.addSubnet("64:ff9b:1::", 48, "ipv6");
deniedV6.addSubnet("fc00::", 7, "ipv6");
deniedV6.addSubnet("fe80::", 10, "ipv6");
deniedV6.addSubnet("fec0::", 10, "ipv6");
deniedV6.addSubnet("ff00::", 8, "ipv6");
deniedV6.addSubnet("64:ff9b::", 96, "ipv6");

export async function assertPublicUrl(raw: string): Promise<UrlGuardResult> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, why: "不是一个合法的 URL" };
  }

  /**
   * 【定】只允许 http / https。
   *
   * `file:` 会让 fetch 去读本地文件 —— 那等于给读黑名单开一个后门，
   * 而且是绕过 `read_file` 的那种。`data:` / `blob:` 同理没有意义。
   */
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, why: `只允许 http / https，收到 ${url.protocol}` };
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (DENIED_HOSTNAMES.has(host)) {
    return { ok: false, why: `指向本机（${host}）` };
  }
  // `.local` 是 mDNS 的保留域，一律指向局域网。
  if (host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, why: `指向局域网保留域（${host}）` };
  }

  // 字面量 IP：直接判。
  if (isIP(host)) {
    return isPrivateAddress(host)
      ? { ok: false, why: `是私网 / 回环 / 链路本地地址（${host}）` }
      : { ok: true, url };
  }

  /**
   * 域名：解析之后再判。
   *
   * 解析失败**不拒绝** —— 那是「连不上」，交给 fetch 去报一个诚实的
   * DNS 错误。在这里把它报成「安全拒绝」会误导排查方向。
   */
  try {
    const addrs = await lookup(host, { all: true });
    for (const a of addrs) {
      if (isPrivateAddress(a.address)) {
        return {
          ok: false,
          why:
            `域名 ${host} 解析到私网地址 ${a.address}。` +
            `「指向内网的公开域名」是 SSRF 的标准绕过手法，已拒绝。`,
        };
      }
    }
  } catch {
    /* 解析不了就让 fetch 去报 DNS 错误，这里不越俎代庖 */
  }

  return { ok: true, url };
}

/**
 * 回环 / 私网 / 链路本地 / 唯一本地地址。
 *
 * 覆盖 IPv4 与 IPv6 两族。`::ffff:127.0.0.1` 这种 IPv4-mapped 形式要
 * 单独摊平 —— 它看起来是 IPv6，实际打到的是 IPv4 回环。
 */
export function isPrivateAddress(addr: string): boolean {
  const bare = addr.toLowerCase().replace(/^\[|\]$/g, "");
  if (bare.includes(":")) {
    if (isIP(bare) !== 6 || bare.includes("%")) return true;
    if (deniedV6.check(bare, "ipv6")) return true;

    // 用 URL 统一 IPv4-mapped IPv6 的点分、十六进制和展开形式。
    const canonical = new URL(`http://[${bare}]/`).hostname;
    const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(canonical);
    if (!mapped) return false;
    const hi = Number.parseInt(mapped[1]!, 16);
    const lo = Number.parseInt(mapped[2]!, 16);
    return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }

  const p = bare.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return false;
  const [x, y] = p as [number, number, number, number];

  if (x === 0) return true;                       // 0.0.0.0/8
  if (x === 10) return true;                      // 10.0.0.0/8
  if (x === 127) return true;                     // 回环
  if (x === 169 && y === 254) return true;        // 链路本地，含云元数据服务
  if (x === 172 && y >= 16 && y <= 31) return true; // 172.16.0.0/12
  if (x === 192 && y === 168) return true;        // 192.168.0.0/16
  if (x === 100 && y >= 64 && y <= 127) return true; // 运营商级 NAT
  if (x >= 224) return true;                      // 组播与保留段
  return false;
}
