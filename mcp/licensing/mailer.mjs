import { configured } from './config.mjs';
// Key email composition and Resend delivery. Key plaintext lives only in the outgoing body.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function buildKeyEmail({ key, endpoint, purchaseUrl, replacement = false }) {
  const subject = replacement ? '你的 Aurora MCP 新金鑰' : '你的 Aurora MCP 金鑰';
  const voided = '如果你收過較早的金鑰，它已經失效，請改用這一把，並更新原本的連線設定。';
  const pathUrl = `${endpoint}/k/${key}`;
  const value = `Bearer ${key}`;
  const command = `claude mcp add --transport http aurora ${endpoint} --header "Authorization: ${value}"`;
  const remove = 'claude mcp remove aurora';
  const lines = [
    '感謝你購買 Aurora MCP！以下是你的專屬金鑰：',
    '',
    key,
    '',
    ...(replacement ? [voided, ''] : []),
    '設定方式一：軟體只能填網址時，直接貼上這個網址（內含金鑰，請當成密碼保管）',
    pathUrl,
    '',
    '設定方式二：軟體可以設定標頭（Header）時，分別填入',
    `網址：${endpoint}`,
    '標頭名稱：Authorization',
    `標頭的值：${value}`,
    '',
    '使用 Claude Code 時，執行這一行：',
    command,
    ...(replacement ? [`如果之前加過，先執行：${remove}`] : []),
    '',
    '使用額度：每把金鑰每日最多 10 次渲染、500 次請求（每日重置）。',
    '渲染結果需開啟回傳的 renderUrl 才能取得音檔。',
    '',
    '請勿分享此金鑰；如外洩，請回覆此信，我們會為你換發新金鑰。',
  ];
  if (configured(purchaseUrl)) lines.push('', `購買頁面：${purchaseUrl}`);
  const text = lines.join('\n');
  const html = `<div style="font-family:sans-serif;line-height:1.6">
<p>感謝你購買 Aurora MCP！以下是你的專屬金鑰：</p>
<p><code style="font-size:16px">${esc(key)}</code></p>
${replacement ? `<p><b>${voided}</b></p>\n` : ''}<p><b>設定方式一：</b>軟體只能填網址時，直接貼上這個網址（內含金鑰，請當成密碼保管）<br><code>${esc(pathUrl)}</code></p>
<p><b>設定方式二：</b>軟體可以設定標頭（Header）時，分別填入<br>網址：<code>${esc(endpoint)}</code><br>標頭名稱：<code>Authorization</code><br>標頭的值：<code>${esc(value)}</code></p>
<p>使用 Claude Code 時，執行這一行：<br><code>${esc(command)}</code>${replacement ? `<br>如果之前加過，先執行：<code>${remove}</code>` : ''}</p>
<p>使用額度：每把金鑰每日最多 10 次渲染、500 次請求（每日重置）。<br>渲染結果需開啟回傳的 renderUrl 才能取得音檔。</p>
<p>請勿分享此金鑰；如外洩，請回覆此信，我們會為你換發新金鑰。</p>${configured(purchaseUrl) ? `\n<p>購買頁面：<a href="${esc(purchaseUrl)}">${esc(purchaseUrl)}</a></p>` : ''}
</div>`;
  return { subject, text, html };
}

export async function sendMail(env, { to, subject, text, html }) {
  if (!env.RESEND_API_KEY || !configured(env.MAIL_FROM)) throw new Error('MAIL_NOT_CONFIGURED');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text, html, ...(configured(env.OWNER_EMAIL) ? { reply_to: env.OWNER_EMAIL } : {}) }),
  });
  if (!res.ok) throw new Error('MAIL_FAILED: HTTP ' + res.status);
}

export async function notifyOwner(env, { subject, text }) {
  if (!configured(env.OWNER_EMAIL)) return;
  try {
    await sendMail(env, { to: env.OWNER_EMAIL, subject, text, html: `<pre>${esc(text)}</pre>` });
  } catch (err) {
    console.error('notifyOwner failed: ' + err.message);
  }
}
