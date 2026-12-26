export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (e) {
        // 把异常变成看得懂的 JSON，别让浏览器只看到 1101
        const msg = String((e && e.message) || e || '未知错误');
        const quota = /limit|quota|429|exceeded|too many|rate/i.test(msg);
        return json({
          ok: false,
          error: quota
            ? 'KV 写入额度用完了（一个账号每天 1000 次写，全站共用），北京时间早上 8 点重置。原始错误：' + msg
            : '服务器错误：' + msg
        }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

async function readList(env) {
  if (!env.MESSAGES_KV) return [];
  const raw = await env.MESSAGES_KV.get('messages');
  if (!raw) return [];
  try { return JSON.parse(raw); } catch { return []; }
}

async function saveList(env, list) {
  await env.MESSAGES_KV.put('messages', JSON.stringify(list.slice(0, 500)));
}

const BAD_RE = /(https?:\/\/|www\.|\.(?:com|cn|net|org|top|xyz|vip|cc|me|tv|link)\b|t\.me|telegram|\btg\b|qq|扣扣|微信|vx|v信|weixin|\bwx\b|加我|加群|群号|二维码|扫码|私聊|代下|有偿|付费|\b[1-9]\d{4,11}\b)/i;
const DEFAULT_NOTICE = '欢迎━(*｀∀´*)ノ亻!';

async function handleApi(request, env, url) {
  // 自检：浏览器打开 /api/health 就能看出 KV 绑没绑、公告读不读得到
  if (url.pathname === '/api/health' && request.method === 'GET') {
    let notice = null, msg = '';
    try { notice = await env.MESSAGES_KV.get('notice'); } catch (e) { msg = String(e && e.message || e); }
    return json({ ok: !msg, kv: !!env.MESSAGES_KV, notice: notice || DEFAULT_NOTICE, err: msg });
  }

  if (!env.MESSAGES_KV) {
    return json({ ok: false, error: '留言板未配置：请在 Cloudflare Pages 绑定 KV 变量 MESSAGES_KV' }, 500);
  }

  // 网盘板块置顶公告（可后台改）
  if (url.pathname === '/api/notice' && request.method === 'GET') {
    const notice = (await env.MESSAGES_KV.get('notice')) || DEFAULT_NOTICE;
    return json({ ok: true, notice });
  }

  // 获取公开留言、求资源统计、最新留言时间
  if (url.pathname === '/api/messages' && request.method === 'GET') {
    const list = await readList(env);
    const approved = list
      .filter(m => m.status === 'approved')
      .sort((a, b) => (b.ts || 0) - (a.ts || 0));

    const demandMap = {};
    approved.forEach(m => {
      if (m.type === '求资源' && m.game) {
        const key = m.game.trim();
        if (key) demandMap[key] = (demandMap[key] || 0) + 1;
      }
    });

    // 1 人求也展示，按人数从多到少排
    const demands = Object.entries(demandMap)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count }));

    const latestTimeTs = approved.length ? approved[0].ts : null;

    return json({ ok: true, messages: approved, demands, latestTimeTs });
  }

  // 提交留言/求资源
  if (url.pathname === '/api/messages' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: '请求格式错误' }, 400); }

    const type = body.type === '求资源' ? '求资源' : '留言';
    const game = (body.game || '').trim().slice(0, 50);
    const nickname = (body.nickname || '').trim().slice(0, 20) || '匿名';
    const content = (body.content || '').trim().slice(0, 300);

    if (!content) return json({ ok: false, error: '请填写内容' }, 400);
    if (type === '求资源' && !game) return json({ ok: false, error: '请填写游戏名称' }, 400);

    const allText = `${nickname}\n${game}\n${content}`;
    if (BAD_RE.test(allText)) {
      return json({ ok: false, error: '包含广告、链接、QQ 或微信号，已被自动拦截' }, 400);
    }

    const list = await readList(env);
    list.unshift({
      id: crypto.randomUUID(),
      type,
      game: type === '求资源' ? game : '',
      nickname,
      content,
      reply: '',
      status: 'pending',
      ts: Date.now()
    });
    await saveList(env, list);
    return json({ ok: true });
  }

  // 站长后台接口
  if (url.pathname === '/api/admin' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, error: '请求格式错误' }, 400); }

    const pwd = env.ADMIN_PASSWORD || 'xintan888';
    if (body.password !== pwd) return json({ ok: false, error: '密码错误' }, 401);

    const list = await readList(env);
    const action = body.action;

    if (action === 'list_pending') {
      const pending = list
        .filter(m => m.status === 'pending')
        .sort((a, b) => (b.ts || 0) - (a.ts || 0));

      const approved = list
        .filter(m => m.status === 'approved')
        .sort((a, b) => (b.ts || 0) - (a.ts || 0));

      const notice = (await env.MESSAGES_KV.get('notice')) || DEFAULT_NOTICE;
      return json({ ok: true, pending, approved, notice });
    }

    if (action === 'update_notice') {
      const notice = (body.notice || '').trim().slice(0, 500) || DEFAULT_NOTICE;
      await env.MESSAGES_KV.put('notice', notice);
      return json({ ok: true, notice });
    }

    // 后台自检：只读不写，能看出 KV 绑没绑、公告读不读得到
    if (action === 'diag') {
      let notice = null, err = '';
      try { notice = await env.MESSAGES_KV.get('notice'); } catch (e) { err = String(e && e.message || e); }
      return json({ ok: !err, kv: !!env.MESSAGES_KV, notice: notice || DEFAULT_NOTICE, err });
    }

    if (action === 'approve') {
      const item = list.find(m => m.id === body.id);
      if (!item) return json({ ok: false, error: '找不到该留言' }, 404);
      item.status = 'approved';
      item.reply = (body.reply || '').trim().slice(0, 200);
      item.ts = Date.now();
      await saveList(env, list);
      return json({ ok: true });
    }

    if (action === 'reject' || action === 'delete') {
      const idx = list.findIndex(m => m.id === body.id);
      if (idx === -1) return json({ ok: false, error: '找不到该留言' }, 404);
      list.splice(idx, 1);
      await saveList(env, list);
      return json({ ok: true });
    }

    if (action === 'update_reply') {
      const item = list.find(m => m.id === body.id);
      if (!item) return json({ ok: false, error: '找不到该留言' }, 404);
      item.reply = (body.reply || '').trim().slice(0, 200);
      await saveList(env, list);
      return json({ ok: true });
    }

    return json({ ok: false, error: '未知操作' }, 400);
  }

  return json({ ok: false, error: '接口不存在' }, 404);
}