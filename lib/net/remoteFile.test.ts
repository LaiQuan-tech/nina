/**
 * lib/net/remoteFile.ts 的 SSRF 防護測試：私有位址（IPv4／IPv6／IPv4-mapped／CGNAT／metadata）、非 https、
 * DNS rebinding（連線釘 IP）、redirect 到私有／非 https／超過 3 跳、串流超量即斷、逾時、Drive／Dropbox 轉換。
 * 不連外網：resolver 與單跳連線都注入；「釘 IP」與「串流計量」用本機 http server 實測 getPinned。
 */
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  assertUrlShape,
  directDownloadUrl,
  fetchRemoteFile,
  getPinned,
  isPrivateAddress,
  RemoteFetchError,
  resolvePublic,
  type Hop,
  type Resolved,
} from "./remoteFile";

const PUBLIC: Resolved = { address: "93.184.216.34", family: 4 };

test("私有／保留位址一律擋：IPv4、CGNAT、metadata、IPv6 loopback／ULA／link-local、IPv4-mapped、NAT64、6to4", () => {
  for (const a of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.254",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe80::1%en0",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "2002:7f00:0001::1",
    "2001:db8::1",
    "ff02::1",
    "not-an-ip",
  ]) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ["93.184.216.34", "8.8.8.8", "100.128.0.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isPrivateAddress(a), false, a);
  }
});

test("網址形狀：只收 https、443、不帶帳密、主機名不能是 localhost／內網 IP／數字 IP 變形", () => {
  for (const bad of [
    "http://example.com/a.pdf",
    "ftp://example.com/a.pdf",
    "file:///etc/passwd",
    "https://user:pw@example.com/a.pdf",
    "https://example.com:8443/a.pdf",
    "https://localhost/a.pdf",
    "https://foo.localhost/a.pdf",
    "https://nas.local/a.pdf",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://127.0.0.1/a.pdf",
    "https://[::1]/a.pdf",
    "https://[::ffff:127.0.0.1]/a.pdf",
    "https://169.254.169.254/latest/meta-data/",
    "https://2130706433/a.pdf",
    "https://0x7f000001/a.pdf",
    "https://10.0.0.1/a.pdf",
    "not a url",
  ]) {
    assert.throws(() => assertUrlShape(bad), RemoteFetchError, bad);
  }
  assert.equal(assertUrlShape("https://example.com/a.pdf").hostname, "example.com");
});

test("DNS 解析：任何一個位址是私有就整個拒絕（擋 A 記錄混入 127.0.0.1）；查不到也拒絕", async () => {
  await assert.rejects(resolvePublic("evil.example", async () => [PUBLIC, { address: "127.0.0.1", family: 4 }]), /內網/);
  await assert.rejects(resolvePublic("evil.example", async () => [{ address: "::ffff:10.0.0.5", family: 6 }]), /內網/);
  await assert.rejects(resolvePublic("evil.example", async () => [{ address: "100.100.1.1", family: 4 }]), /內網/);
  await assert.rejects(resolvePublic("evil.example", async () => []), /內網/);
  await assert.rejects(
    resolvePublic("nx.example", async () => {
      throw new Error("ENOTFOUND");
    }),
    /查不到主機/
  );
  assert.deepEqual(await resolvePublic("ok.example", async () => [PUBLIC]), PUBLIC);
});

function hopOk(body: string | Buffer, contentType = "application/pdf"): Hop {
  return { status: 200, location: null, body: new Uint8Array(Buffer.from(body)), contentType };
}

test("🔴 DNS rebinding：每一跳只解析一次，連線用的就是驗過的那個 IP（第二次解析變 127.0.0.1 也不會被用到）", async () => {
  let calls = 0;
  const resolver = async () => {
    calls += 1;
    return calls === 1 ? [PUBLIC] : [{ address: "127.0.0.1", family: 4 }];
  };
  const pinnedSeen: Resolved[] = [];
  const r = await fetchRemoteFile("https://rebind.example/a.pdf", {
    maxBytes: 1000,
    resolver,
    get: async (_u, pinned) => {
      pinnedSeen.push(pinned);
      return hopOk("%PDF-1.7 ok");
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(pinnedSeen, [PUBLIC]);
  assert.equal(r.bytes.toString(), "%PDF-1.7 ok");
});

test("🔴 redirect：每一跳重新驗；轉到私有 IP、轉到 http、轉到 localhost、超過 3 跳一律拒絕", async () => {
  const redirectTo = (loc: string) => async (): Promise<Hop> => ({ status: 302, location: loc, body: null, contentType: null });
  // 轉到網址字面是私有 IP
  await assert.rejects(
    fetchRemoteFile("https://a.example/x", { maxBytes: 100, resolver: async () => [PUBLIC], get: redirectTo("https://127.0.0.1/x") }),
    /內網/
  );
  // 轉到 http
  await assert.rejects(
    fetchRemoteFile("https://a.example/x", { maxBytes: 100, resolver: async () => [PUBLIC], get: redirectTo("http://b.example/x") }),
    /https/
  );
  // 轉到主機名，解析出來是私有（metadata）
  let n = 0;
  await assert.rejects(
    fetchRemoteFile("https://a.example/x", {
      maxBytes: 100,
      resolver: async (host) => (host === "a.example" ? [PUBLIC] : [{ address: "169.254.169.254", family: 4 }]),
      get: async () => {
        n += 1;
        return { status: 301, location: "https://internal.example/latest", body: null, contentType: null };
      },
    }),
    /內網/
  );
  assert.equal(n, 1, "轉到私有位址的那一跳不會發出連線");
  // 超過 3 跳
  let hops = 0;
  await assert.rejects(
    fetchRemoteFile("https://a.example/0", {
      maxBytes: 100,
      resolver: async () => [PUBLIC],
      get: async (u) => {
        hops += 1;
        return { status: 302, location: `https://a.example/${Number(u.pathname.slice(1)) + 1}`, body: null, contentType: null };
      },
    }),
    /轉址太多次/
  );
  assert.equal(hops, 4);
  // 3 跳以內正常
  const ok = await fetchRemoteFile("https://a.example/0", {
    maxBytes: 100,
    resolver: async () => [PUBLIC],
    get: async (u) =>
      u.pathname === "/3" ? hopOk("%PDF-") : { status: 302, location: `/${Number(u.pathname.slice(1)) + 1}`, body: null, contentType: null },
  });
  assert.equal(ok.redirects, 3);
  assert.equal(ok.finalUrl, "https://a.example/3");
});

test("非 2xx、空檔、逾時都回清楚的錯誤；連線錯誤不外洩內部細節", async () => {
  await assert.rejects(
    fetchRemoteFile("https://a.example/x", { maxBytes: 100, resolver: async () => [PUBLIC], get: async () => ({ status: 403, location: null, body: null, contentType: null }) }),
    /403.*知道連結的人/
  );
  await assert.rejects(
    fetchRemoteFile("https://a.example/x", { maxBytes: 100, resolver: async () => [PUBLIC], get: async () => hopOk("") }),
    /空的/
  );
  await assert.rejects(
    fetchRemoteFile("https://a.example/x", {
      maxBytes: 100,
      timeoutMs: 50,
      resolver: async () => [PUBLIC],
      get: (_u, _p, _m, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
    }),
    /逾時/
  );
  await assert.rejects(
    fetchRemoteFile("https://a.example/x", {
      maxBytes: 100,
      resolver: async () => [PUBLIC],
      get: async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.9:443");
      },
    }),
    (err: Error) => err instanceof RemoteFetchError && !err.message.includes("10.0.0.9")
  );
});

/* ---------------- 本機 http server：實測 getPinned 的釘 IP 與串流計量 ---------------- */

async function withServer(handler: Parameters<typeof createServer>[1], fn: (port: number) => Promise<void>) {
  const server: Server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const httpReq = httpRequest as unknown as Parameters<typeof getPinned>[4];

test("🔴 getPinned：主機名完全不解析，socket 直接連到釘住的 IP（rebinding 無從發生）", async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(`%PDF-host=${req.headers.host}`);
    },
    async (port) => {
      const ac = new AbortController();
      // 這個主機名在 DNS 上根本不存在：能連上就證明沒有再解析，而是用了釘住的 127.0.0.1
      const hop = await getPinned(new URL(`http://does-not-exist.invalid:${port}/a.pdf`), { address: "127.0.0.1", family: 4 }, 1000, ac.signal, httpReq);
      assert.equal(hop.status, 200);
      assert.match(Buffer.from(hop.body!).toString(), /^%PDF-host=does-not-exist\.invalid/);
    }
  );
});

test("🔴 getPinned：沒有 Content-Length 的串流超過上限立刻中止；Content-Length 宣告超量直接拒絕", async () => {
  let sentChunks = 0;
  await withServer(
    (req, res) => {
      if (req.url === "/declared") {
        res.writeHead(200, { "content-length": "5000" });
        res.end(Buffer.alloc(5000));
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" }); // chunked，不帶長度
      const timer = setInterval(() => {
        sentChunks += 1;
        if (!res.write(Buffer.alloc(1024)) && sentChunks > 200) clearInterval(timer);
        if (sentChunks > 200) {
          clearInterval(timer);
          res.end();
        }
      }, 1);
      res.on("close", () => clearInterval(timer));
    },
    async (port) => {
      const ac = new AbortController();
      const pinned = { address: "127.0.0.1", family: 4 };
      await assert.rejects(getPinned(new URL(`http://x.invalid:${port}/stream`), pinned, 4096, ac.signal, httpReq), /超過上限/);
      assert.ok(sentChunks < 200, `應該在收到約 4KB 時就斷線，實際伺服器送了 ${sentChunks} 塊`);
      await assert.rejects(getPinned(new URL(`http://x.invalid:${port}/declared`), pinned, 4096, ac.signal, httpReq), /超過上限/);
    }
  );
});

test("getPinned：3xx 不讀內文、回 location；4xx 回狀態碼", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/r") {
        res.writeHead(302, { location: "https://elsewhere.example/f.pdf" });
        res.end("ignored");
        return;
      }
      res.writeHead(404);
      res.end("nope");
    },
    async (port) => {
      const ac = new AbortController();
      const pinned = { address: "127.0.0.1", family: 4 };
      const r = await getPinned(new URL(`http://x.invalid:${port}/r`), pinned, 100, ac.signal, httpReq);
      assert.deepEqual([r.status, r.location, r.body], [302, "https://elsewhere.example/f.pdf", null]);
      const nf = await getPinned(new URL(`http://x.invalid:${port}/nf`), pinned, 100, ac.signal, httpReq);
      assert.equal(nf.status, 404);
      assert.equal(nf.body, null);
    }
  );
});

test("Google 雲端硬碟／Dropbox 分享連結 → 直接下載網址；其他網址原樣", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  assert.equal(directDownloadUrl(`https://drive.google.com/file/d/${id}/view?usp=sharing`), `https://drive.google.com/uc?export=download&id=${id}`);
  assert.equal(directDownloadUrl(`https://drive.google.com/file/d/${id}`), `https://drive.google.com/uc?export=download&id=${id}`);
  assert.equal(directDownloadUrl(`https://drive.google.com/open?id=${id}`), `https://drive.google.com/uc?export=download&id=${id}`);
  assert.equal(directDownloadUrl(`https://drive.google.com/uc?id=${id}&export=view`), `https://drive.google.com/uc?export=download&id=${id}`);
  assert.equal(directDownloadUrl("https://www.dropbox.com/s/abc123/file.pdf?dl=0"), "https://www.dropbox.com/s/abc123/file.pdf?dl=1");
  assert.equal(
    directDownloadUrl("https://www.dropbox.com/scl/fi/xyz/file.pdf?rlkey=k1&dl=0"),
    "https://www.dropbox.com/scl/fi/xyz/file.pdf?rlkey=k1&dl=1"
  );
  assert.equal(directDownloadUrl("https://www.dropbox.com/scl/fi/xyz/file.pdf?rlkey=k1"), "https://www.dropbox.com/scl/fi/xyz/file.pdf?rlkey=k1&dl=1");
  assert.equal(directDownloadUrl("  https://example.com/a.pdf  "), "https://example.com/a.pdf");
  // 轉換後主機仍是 Google／Dropbox，SSRF 檢查照樣適用；不是網址就原樣交給後面的檢查拒絕
  assert.equal(directDownloadUrl("not a url"), "not a url");
  assert.equal(directDownloadUrl("http://drive.google.com/file/d/" + id + "/view").startsWith("https://"), true);
});
