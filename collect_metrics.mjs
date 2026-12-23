/**
 * Creator Metrics Hub — Zero-Dependency GitHub Actions Collector (Node 22+)
 *
 * Reads active accounts from your Google Sheet via Apps Script webhook,
 * fetches YouTube Data API v3 + Instagram Graph API v21.0 metrics,
 * and appends timestamped rows back into the Metrics tab.
 *
 * Required GitHub Repository Secrets:
 *   SHEET_WEBHOOK_URL     (Apps Script Web App /exec URL)
 *   SHEET_WEBHOOK_SECRET  (matching WEBHOOK_SECRET Script Property)
 *
 * Optional GitHub Repository Secrets:
 *   YOUTUBE_API_KEY         (free YouTube Data API v3 key for public channels)
 *   INSTAGRAM_ACCESS_TOKEN  (fallback IG Graph API token if token_secret_name is blank)
 *   <token_secret_name>     (per-account IG/YT token named in your Accounts tab)
 */

const WEBHOOK_URL = (process.env.SHEET_WEBHOOK_URL || '').trim();
const WEBHOOK_SECRET = (process.env.SHEET_WEBHOOK_SECRET || '').trim();
const GRAPH_VERSION = 'v21.0';

function isActive(val) {
  const s = String(val || '').trim().toUpperCase();
  return s === 'TRUE' || s === '1' || s === 'YES';
}

function normalizeHandle(h) {
  const s = String(h || '').trim();
  if (!s) return '';
  return s.startsWith('@') ? s : `@${s}`;
}

function baseRow(timestampUtc, platform, handle, accountId, status) {
  return {
    timestamp_utc: timestampUtc,
    platform,
    handle,
    account_id: accountId || '',
    followers_or_subs: '',
    total_views_or_impressions: '',
    total_posts_or_videos: '',
    recent_item_id: '',
    recent_views: '',
    recent_likes: '',
    recent_comments: '',
    recent_shares_or_saves: '',
    status,
  };
}

async function callWebhook(payload) {
  const resp = await fetch(WEBHOOK_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, token: WEBHOOK_SECRET }),
  });
  const text = await resp.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Webhook returned non-JSON (HTTP ${resp.status}). Check SHEET_WEBHOOK_URL deployment.`);
  }
  if (!resp.ok || !json.ok) {
    throw new Error(json.error || `Webhook request failed (HTTP ${resp.status}).`);
  }
  return json;
}

async function fetchYouTubeAccount(account, timestampUtc) {
  const handle = normalizeHandle(account.handle);
  const rawId = String(account.channel_or_ig_id || '').trim();
  const secretName = String(account.token_secret_name || '').trim() || 'YOUTUBE_API_KEY';
  const apiKey = (process.env[secretName] || process.env.YOUTUBE_API_KEY || '').trim();

  if (!apiKey) {
    return baseRow(timestampUtc, 'youtube', handle, rawId, `MISSING_SECRET:${secretName}`);
  }

  const isChannelId = /^UC[a-zA-Z0-9_-]{20,}$/.test(rawId);
  const lookupParam = isChannelId
    ? `id=${encodeURIComponent(rawId)}`
    : `forHandle=${encodeURIComponent(handle.replace(/^@/, ''))}`;

  const chUrl = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&${lookupParam}&key=${encodeURIComponent(apiKey)}`;
  const chResp = await fetch(chUrl);
  const chData = await chResp.json();

  if (!chResp.ok) {
    const code = chResp.status;
    if (code === 429 || chData?.error?.errors?.[0]?.reason === 'quotaExceeded') {
      return baseRow(timestampUtc, 'youtube', handle, rawId, 'RATE_LIMITED_BUC');
    }
    const msg = String(chData?.error?.message || `HTTP_${code}`).slice(0, 80);
    return baseRow(timestampUtc, 'youtube', handle, rawId, `ERROR:${msg}`);
  }

  const item = chData?.items?.[0];
  if (!item) {
    return baseRow(timestampUtc, 'youtube', handle, rawId, 'NO_DATA');
  }

  const row = baseRow(timestampUtc, 'youtube', handle, item.id || rawId, 'OK');
  row.followers_or_subs = Number(item.statistics?.subscriberCount || 0);
  row.total_views_or_impressions = Number(item.statistics?.viewCount || 0);
  row.total_posts_or_videos = Number(item.statistics?.videoCount || 0);

  // Pull most recent uploaded video metrics
  const uploadsId = item.contentDetails?.relatedPlaylists?.uploads;
  if (uploadsId) {
    try {
      const plResp = await fetch(
        `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsId)}&maxResults=1&key=${encodeURIComponent(apiKey)}`,
      );
      if (plResp.ok) {
        const plData = await plResp.json();
        const vidId = plData?.items?.[0]?.contentDetails?.videoId;
        if (vidId) {
          row.recent_item_id = vidId;
          const vResp = await fetch(
            `https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(vidId)}&key=${encodeURIComponent(apiKey)}`,
          );
          if (vResp.ok) {
            const vData = await vResp.json();
            const stats = vData?.items?.[0]?.statistics;
            if (stats) {
              row.recent_views = Number(stats.viewCount || 0);
              row.recent_likes = Number(stats.likeCount || 0);
              row.recent_comments = Number(stats.commentCount || 0);
              row.recent_shares_or_saves = 0;
            }
          }
        }
      }
    } catch {
      // Keep channel-level totals even if latest video lookup fails
    }
  }

  return row;
}

async function fetchInstagramAccount(account, timestampUtc) {
  const handle = normalizeHandle(account.handle);
  const igId = String(account.channel_or_ig_id || '').trim();
  const secretName = String(account.token_secret_name || '').trim() || 'INSTAGRAM_ACCESS_TOKEN';
  const token = (process.env[secretName] || process.env.INSTAGRAM_ACCESS_TOKEN || '').trim();

  if (!token) {
    return baseRow(timestampUtc, 'instagram', handle, igId, `MISSING_SECRET:${secretName}`);
  }
  if (!igId) {
    return baseRow(timestampUtc, 'instagram', handle, '', 'ERROR:MISSING_IG_ID');
  }

  const profileResp = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(igId)}?fields=id,username,followers_count,media_count&access_token=${encodeURIComponent(token)}`,
  );
  const profile = await profileResp.json();

  if (!profileResp.ok) {
    const errCode = profile?.error?.code;
    if (profileResp.status === 429 || errCode === 4 || errCode === 17 || errCode === 32 || errCode === 80007) {
      return baseRow(timestampUtc, 'instagram', handle, igId, 'RATE_LIMITED_BUC');
    }
    const msg = String(profile?.error?.message || `HTTP_${profileResp.status}`).slice(0, 80);
    return baseRow(timestampUtc, 'instagram', handle, igId, `ERROR:${msg}`);
  }

  const row = baseRow(timestampUtc, 'instagram', handle, profile.id || igId, 'OK');
  row.followers_or_subs = Number(profile.followers_count || 0);
  row.total_posts_or_videos = Number(profile.media_count || 0);

  // Pull total account views/reach (best-effort; depends on IG account insights access)
  try {
    const acctInsightsResp = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(igId)}/insights?metric=reach&period=days_28&access_token=${encodeURIComponent(token)}`,
    );
    if (acctInsightsResp.ok) {
      const ins = await acctInsightsResp.json();
      const val = ins?.data?.[0]?.values?.[0]?.value;
      if (typeof val === 'number') row.total_views_or_impressions = val;
    }
  } catch {
    // Optional metric
  }

  // Pull latest post/reel breakdown
  try {
    const mediaResp = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(igId)}/media?fields=id,like_count,comments_count&limit=1&access_token=${encodeURIComponent(token)}`,
    );
    if (mediaResp.ok) {
      const mediaData = await mediaResp.json();
      const latest = mediaData?.data?.[0];
      if (latest) {
        row.recent_item_id = latest.id || '';
        row.recent_likes = Number(latest.like_count || 0);
        row.recent_comments = Number(latest.comments_count || 0);

        const mInsResp = await fetch(
          `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(latest.id)}/insights?metric=views,reach,shares,saved&access_token=${encodeURIComponent(token)}`,
        );
        if (mInsResp.ok) {
          const mIns = await mInsResp.json();
          const metrics = mIns?.data || [];
          const findVal = (name) => {
            const entry = metrics.find((m) => m.name === name);
            return Number(entry?.values?.[0]?.value || 0);
          };
          row.recent_views = findVal('views') || findVal('reach');
          row.recent_shares_or_saves = findVal('shares') + findVal('saved');
        }
      }
    }
  } catch {
    // Keep account-level totals even if media insights fail
  }

  return row;
}

async function main() {
  if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
    throw new Error('SHEET_WEBHOOK_URL and SHEET_WEBHOOK_SECRET environment variables are required.');
  }

  const timestampUtc = new Date().toISOString();
  console.log(`[${timestampUtc}] Reading Accounts tab from Google Sheet...`);
  const listResp = await callWebhook({ action: 'list_accounts' });
  const activeAccounts = (listResp.accounts || []).filter((a) => isActive(a.active));
  console.log(`Found ${activeAccounts.length} active account(s).`);

  if (activeAccounts.length === 0) {
    console.log('Nothing to collect.');
    return;
  }

  const rows = [];
  for (const acct of activeAccounts) {
    const platform = String(acct.platform || '').trim().toLowerCase();
    try {
      if (platform === 'youtube' || platform === 'yt') {
        rows.push(await fetchYouTubeAccount(acct, timestampUtc));
      } else if (platform === 'instagram' || platform === 'ig') {
        rows.push(await fetchInstagramAccount(acct, timestampUtc));
      } else {
        rows.push(baseRow(timestampUtc, platform || 'unknown', normalizeHandle(acct.handle), acct.channel_or_ig_id, 'ERROR:UNKNOWN_PLATFORM'));
      }
    } catch (err) {
      const msg = String(err?.message || 'UNEXPECTED_ERROR').slice(0, 80);
      rows.push(baseRow(timestampUtc, platform || 'unknown', normalizeHandle(acct.handle), acct.channel_or_ig_id, `ERROR:${msg}`));
    }
  }

  const appendResp = await callWebhook({ action: 'append_metrics', rows });
  const okCount = rows.filter((r) => r.status === 'OK').length;
  const issueCount = rows.length - okCount;
  console.log(`Appended ${appendResp.appended} row(s) to Metrics (${okCount} OK, ${issueCount} need attention).`);
}

main().catch((err) => {
  console.error('Collector failed:', err.message);
  process.exit(1);
});
