export function nextFrame() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export const messageFixture = `
  function messageResult(bin,args,timeout,beforeSend) {
    if (bin!=="/usr/bin/python3") return null;
    if (args.at(-1)?.includes("sys.version_info")) return {code:0,stdout:"/tmp",stderr:""};
    if (timeout<=60000 || !args.at(-7)?.includes("events.subscribe") || args.at(-3)!=="")return null;
    const recipient = JSON.parse(args.at(-5)), p = JSON.parse(args.at(-4));
    if (!recipient.pid || !p.terminal) throw new Error("Incomplete destination");
    const preflight = beforeSend?.(recipient);
    if(preflight) return preflight;
    return Promise.resolve(hc(["send",...(p.force?["--force"]:p.if?["--if",p.if]:[]),"--",p.terminal,args.at(-1)]))
      .then(result=>result.code===0?{...result,stdout:"delivered"}:result);
  }
  const serverInfo = {code:0,stdout:JSON.stringify({core:{id:"test-server"}}),stderr:""};
`;
