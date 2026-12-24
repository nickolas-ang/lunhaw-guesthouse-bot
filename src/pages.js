// Small server-made pages: setup, email confirm/unsubscribe pages and the email dashboard.
import { escapeHtml } from "./util.js";

const CSS = `
*{box-sizing:border-box}
body{font:15px/1.55 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;background:#FBF7EF;color:#1E2A25}
main{max-width:560px;margin:0 auto;padding:40px max(20px,env(safe-area-inset-right,0px)) 48px max(20px,env(safe-area-inset-left,0px))}
main.wide{max-width:1160px;padding-top:24px}
.brandbar{display:flex;align-items:center;gap:10px;max-width:560px;margin:0 auto;padding:22px max(20px,env(safe-area-inset-right,0px)) 0 max(20px,env(safe-area-inset-left,0px));color:#1E2A25;text-decoration:none}
.brandbar svg{width:32px;height:32px;flex:none}.brandbar rect{fill:#1F5E4B}.brandbar path{fill:none;stroke:#F4E9D2;stroke-width:2;stroke-linecap:round}
.brandbar b{font:700 19px/1 Lora,Georgia,serif}.brandbar span{color:#5B6A63;font-size:13px;padding-left:10px;border-left:1px solid #E4DDCF}
h1{font:700 24px/1.25 Lora,Georgia,serif;margin:0 0 8px;color:#174A3B;text-wrap:balance}
h2{font:700 17px/1.3 Lora,Georgia,serif;margin:0 0 12px;color:#174A3B}
p.sub{margin:0 0 24px;color:#56645E}
ol{padding-left:20px} li{margin:10px 0}
.ok{color:#1F7A4D;font-weight:600}.bad{color:#B3261E;font-weight:600}.muted{color:#5B6A63}
.card{background:#fff;border:1px solid #E3DED3;border-radius:14px;padding:18px 20px;margin:16px 0;min-width:0}
input{width:100%;padding:11px 12px;border:1px solid #C9D3CE;border-radius:10px;font:inherit}
button,.btn{display:inline-block;margin-top:12px;background:#1F5E4B;color:#fff;border:0;border-radius:10px;padding:11px 18px;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
.btn.light,button.light{background:#EEF4F1;color:#1F5E4B}
code{background:#EEF3F0;padding:1px 5px;border-radius:5px}
small{color:#56645E}
.note{font-size:13px;color:#6B4A12;background:#FFF8EA;border:1px solid #F0DEB8;border-left:3px solid #E2B25A;border-radius:10px;padding:10px 14px;margin-top:22px}
`;

const LEAF = `<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9"/><path d="M9 22c0-8 6-13 14-13-1 8-6 14-14 13zm0 0 7-7"/></svg>`;

// page(title, body, status, { brand, wide, extraCss, headers })
export function page(title, bodyHtml, status = 200, opts = {}) {
  const brand = opts.brand
    ? `<a class="brandbar" href="/">${LEAF}<b>Lunhaw Garden</b><span>Panglao · Bohol</span></a>`
    : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escapeHtml(title)}</title><meta name="robots" content="noindex">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%231F5E4B'/%3E%3Cpath d='M9 22c0-8 6-13 14-13-1 8-6 14-14 13zm0 0 7-7' stroke='%23F4E9D2' stroke-width='2' fill='none' stroke-linecap='round'/%3E%3C/svg%3E">
<style>${CSS}${opts.extraCss || ""}</style></head><body>${brand}<main${opts.wide ? ' class="wide"' : ""}>${bodyHtml}</main></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(opts.headers || {}) },
  });
}
