// Turns email content blocks (see sequence.js) into a mobile-friendly HTML email and a plain-text version.
// Table layout and inline styles, because email apps ignore most modern CSS.
import { escapeHtml } from "../util.js";

const C = {
  page: "#F4EFE4", card: "#FFFFFF", line: "#E4DDCF", green: "#1F5E4B", greenInk: "#174A3B",
  cream: "#F4E9D2", ink: "#1E2A25", muted: "#5B6A63", soft: "#6B7A73", boxBg: "#FFF6E3", boxLine: "#F0DEB8",
};
const SANS = "Arial, Helvetica, sans-serif";
const SERIF = "Georgia, 'Times New Roman', serif";

// Escape, then turn **text** into bold.
const rich = (s) => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
const plain = (s) => String(s ?? "").replace(/\*\*(.+?)\*\*/g, "$1");

function blockHtml(b) {
  if (b.p) return `<p style="margin:0 0 16px;">${rich(b.p)}</p>`;
  if (b.small) return `<p style="margin:0 0 16px;font-size:13px;line-height:1.55;color:${C.muted};">${rich(b.small)}</p>`;
  if (b.list) {
    return `<ul style="margin:0 0 18px;padding:0 0 0 22px;">${b.list.map((i) => `<li style="margin:0 0 8px;">${rich(i)}</li>`).join("")}</ul>`;
  }
  if (b.times) {
    const rows = b.times.map(([t, text]) => `<tr>
<td valign="top" style="padding:0 14px 10px 0;width:76px;font:700 14px/1.5 ${SANS};color:${C.green};white-space:nowrap;">${escapeHtml(t)}</td>
<td valign="top" style="padding:0 0 10px;font:15px/1.5 ${SANS};color:${C.ink};">${rich(text)}</td></tr>`).join("");
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px;">${rows}</table>`;
  }
  if (b.button) {
    const [label, href] = b.button;
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 22px;"><tr>
<td style="border-radius:10px;background:${C.green};"><a href="${escapeHtml(href)}" style="display:inline-block;padding:13px 24px;font:700 16px/1.2 ${SANS};color:#FFFFFF;text-decoration:none;border-radius:10px;">${escapeHtml(label)}</a></td>
</tr></table>`;
  }
  if (b.link) {
    const [label, href] = b.link;
    return `<p style="margin:0 0 16px;"><a href="${escapeHtml(href)}" style="color:${C.green};font-weight:700;">${escapeHtml(label)}</a></p>`;
  }
  if (b.box) {
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px;"><tr>
<td style="background:${C.boxBg};border:1px solid ${C.boxLine};border-radius:12px;padding:16px 18px;font:16px/1.55 ${SANS};color:${C.ink};">${rich(b.box)}</td>
</tr></table>`;
  }
  return "";
}

function blockText(b) {
  if (b.p) return plain(b.p);
  if (b.small) return plain(b.small);
  if (b.list) return b.list.map((i) => "• " + plain(i)).join("\n");
  if (b.times) return b.times.map(([t, text]) => `${t}  ${plain(text)}`).join("\n");
  if (b.button || b.link) {
    const [label, href] = b.button || b.link;
    return `${label}:\n${href}`;
  }
  if (b.box) return `>> ${plain(b.box)}`;
  return "";
}

function footerLines(footer) {
  const why = footer.kind === "transactional"
    ? `You're getting this because this address was entered on the guide page at ${footer.host}.`
    : `You're getting this because you asked for our free Bohol guide at ${footer.host}.`;
  return {
    why,
    demo: "Lunhaw Garden Guesthouse is a made-up business. This email is a demo of an automated email follow-up built by Rattanak.",
    place: "Tawala, Panglao Island, Bohol, Philippines",
  };
}

// content: { subject, preheader, blocks, signoff? }  options: { banner?, footer: { kind, host, unsubscribeUrl } }
export function renderEmail({ subject, preheader, blocks, signoff, banner, footer }) {
  const sign = signoff || "The Lunhaw Garden team";
  const f = footerLines(footer);
  const unsub = footer.kind === "transactional" ? "" : footer.unsubscribeUrl;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject)}</title>
<style>
@media (max-width: 600px) { .px { padding-left: 22px !important; padding-right: 22px !important; } }
a { color: ${C.green}; }
</style>
</head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}${"&#8199;&#847; ".repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.page};">
<tr><td align="center" style="padding:24px 12px 32px;">
${banner ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;"><tr>
<td style="padding:0 6px 10px;font:700 11px/1.4 ${SANS};letter-spacing:.6px;text-transform:uppercase;color:${C.soft};text-align:center;">${escapeHtml(banner)}</td></tr></table>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:${C.card};border:1px solid ${C.line};border-radius:16px;">
<tr><td class="px" style="background:${C.green};border-radius:15px 15px 0 0;padding:20px 32px;">
<span style="font:700 21px/1.2 ${SERIF};color:${C.cream};">Lunhaw Garden</span><span style="font:13px/1.2 ${SANS};color:#BFD8CC;">&nbsp;&nbsp;·&nbsp;&nbsp;Panglao, Bohol</span>
</td></tr>
<tr><td class="px" style="padding:28px 32px 6px;font:16px/1.6 ${SANS};color:${C.ink};">
${blocks.map(blockHtml).join("\n")}
<p style="margin:6px 0 26px;">Warmly,<br><strong>${escapeHtml(sign)}</strong></p>
</td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td style="padding:18px 22px 0;font:12px/1.6 ${SANS};color:${C.soft};text-align:center;">
${escapeHtml(f.why)}${unsub ? ` <a href="${escapeHtml(unsub)}" style="color:${C.soft};text-decoration:underline;">Unsubscribe</a> in one tap.` : ""}<br>
${escapeHtml(f.demo)}<br>
${escapeHtml(f.place)}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    banner ? `[${banner}]\n` : "",
    "LUNHAW GARDEN · Panglao, Bohol",
    "",
    blocks.map(blockText).filter(Boolean).join("\n\n"),
    "",
    `Warmly,\n${sign}`,
    "",
    "--",
    f.why,
    unsub ? `Unsubscribe: ${unsub}` : "",
    f.demo,
    f.place,
  ].filter((line, i, all) => !(line === "" && all[i - 1] === "")).join("\n").trim() + "\n";

  return { html, text };
}
