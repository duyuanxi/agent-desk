// resetAt is an absolute timestamp in milliseconds, never a window length.
function resetTime(resetAt, now = Date.now()) {
  if (!Number.isFinite(resetAt) || resetAt <= 0) return null;
  const target = new Date(resetAt);
  if (!Number.isFinite(target.getTime())) return null;
  const today = new Date(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(today.getDate() + 1);
  const day = target.toDateString() === today.toDateString() ? '今天'
    : target.toDateString() === tomorrow.toDateString() ? '明天'
    : `${target.getMonth() + 1}月${target.getDate()}日`;
  const pad = n => String(n).padStart(2, '0');
  const at = `${day} ${pad(target.getHours())}:${pad(target.getMinutes())}`;
  const ms = resetAt - now;
  const minutes = Math.ceil(ms / 60000);
  const hours = Math.floor(minutes / 60);
  const parts = [hours >= 24 && Math.floor(hours / 24) + ' 天',
    hours % 24 && hours % 24 + ' 小时', hours < 24 && minutes % 60 && minutes % 60 + ' 分钟'];
  const countdown = ms <= 0 ? '已到时间，待刷新' : ms < 60000 ? '不到 1 分钟'
    : '还有 ' + parts.filter(Boolean).join(' ');
  return { at, countdown };
}

if (typeof module !== 'undefined') module.exports = { resetTime };
