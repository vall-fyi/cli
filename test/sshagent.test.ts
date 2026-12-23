// vall pass ssh-agent: keys made by OpenSSH (and by Pass's own generator) load, the real ssh-add lists them through the socket,
// and ssh-keygen -Y sign (signing through the agent) gives signatures ssh-keygen -Y verify accepts.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as A from "../src/apps/pass/agent";
import * as C from "../src/apps/pass/crypto";

test("agent: list and sign with ed25519, ecdsa, rsa (OpenSSH checks)", async () => {
  const dir = mkdtempSync(`${tmpdir()}/vall-agent-`);
  for (const [t, b] of [["ed25519", ""], ["ecdsa", "-b 256"], ["rsa", "-b 2048"]]) await $`ssh-keygen -q -t ${t} ${b ? b.split(" ") : []} -N "" -C ${t}@test -f ${dir}/${t}`.quiet();
  const gen = await C.sshKeygen("pass@test");
  await Bun.write(`${dir}/pass.pub`, gen.publicKey + "\n");
  const keys = [...await Promise.all(["ed25519", "ecdsa", "rsa"].map(async (t) => A.loadKey(await Bun.file(`${dir}/${t}`).text()))), await A.loadKey(gen.privateKey)];
  const sock = `${dir}/agent.sock`, signed: string[] = [];
  const stop = A.serve(sock, () => keys, (k) => { signed.push(k.comment); return true; });
  try {
    const listed = (await $`ssh-add -L`.env({ ...process.env, SSH_AUTH_SOCK: sock }).text()).trim().split("\n").map((l) => l.split(" ").slice(0, 2).join(" "));
    for (const f of ["ed25519.pub", "ecdsa.pub", "rsa.pub", "pass.pub"]) expect(listed).toContain((await Bun.file(`${dir}/${f}`).text()).trim().split(" ").slice(0, 2).join(" "));
    await Bun.write(`${dir}/msg`, "hello from vall");
    for (const t of ["ed25519", "ecdsa", "rsa", "pass"]) {
      await $`ssh-keygen -q -Y sign -f ${dir}/${t}.pub -n file ${dir}/msg`.env({ ...process.env, SSH_AUTH_SOCK: sock }).quiet();
      await Bun.write(`${dir}/allowed`, `me ${(await Bun.file(`${dir}/${t}.pub`).text()).trim()}\n`);
      const v = await $`ssh-keygen -Y verify -f ${dir}/allowed -I me -n file -s ${dir}/msg.sig < ${dir}/msg`.nothrow().quiet();
      expect(v.exitCode).toBe(0);
      await $`rm -f ${dir}/msg.sig`;
    }
    expect(signed.length).toBe(4);
    await Bun.write(`${dir}/notes.txt`, "keep"); // --socket <a file that isn't a socket>: refused, not deleted
    expect(() => A.serve(`${dir}/notes.txt`, () => keys)).toThrow(/isn't a socket/); expect(await Bun.file(`${dir}/notes.txt`).text()).toBe("keep");
    // refused: a key with a passphrase; an unknown key; adding keys
    await $`ssh-keygen -q -t ed25519 -N secretpass -f ${dir}/locked`.quiet();
    expect(A.loadKey(await Bun.file(`${dir}/locked`).text())).rejects.toThrow(/passphrase/);
    expect((await A.answer(keys, new Uint8Array([17])))[0]).toBe(5);
  } finally { stop(); await $`rm -rf ${dir}`; }
}, 30_000);
