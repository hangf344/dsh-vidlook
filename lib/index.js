// dsh-vidlook / local-vidlook —— 给 dsh-go 的「看视频」插件（自包含 · 相册直读版）
// 不依赖外部脚本与官方 CLI：Node 直接调百炼官方 OpenAI 兼容接口。
// 看画面：qwen3-vl-plus；看画面+听声音：qwen3.8-omni-flash。
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, readdir, stat, rm, unlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export const name = 'dsh-vidlook'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.HOME ?? '/root', '.dsh')
const BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
const MODEL_SEE = 'qwen3-vl-plus'
const MODEL_HEAR = 'qwen3.8-omni-flash'
const MAX_B64 = 8.8 * 1024 * 1024            // 官方限制 10MB，留余量
const MAX_DURATION = 3600                    // qwen3-vl 官方上限 1 小时
const SEGMENT_SECONDS = 240                  // 超长/超大时按段处理
const CALL_TIMEOUT_MS = 180000               // 单次请求上限（不是 pending，可以放宽）
const VIDEO_EXT = /\.(mp4|mov|avi|mkv|webm|m4v|flv|wmv)$/i
const SCAN_DIRS = [
  '/sdcard/DCIM/Camera',
  '/sdcard/Download',
  '/sdcard/Movies',
  '/sdcard/Movies/',
  '/sdcard/Pictures',
  path.join(process.env.HOME ?? '/root', 'workspace'),
]

const ASK_SEE = '完整描述这段视频：画面内容，按时间顺序说明发生了什么。'
const ASK_HEAR = '完整描述这段视频：画面内容按时间顺序说明；如果有人说话或音乐，把听到的话也写出来。'

const listeners = new Map()   // sessionKey -> emit
const modes = new Map()       // sessionKey -> 'see' | 'hear'
const busy = new Set()

function keyOf(scope) {
  return String(scope?.sessionId ?? 'global')
}

function readKey() {
  const env = (process.env.DASHSCOPE_API_KEY ?? '').trim()
  if (env) return env
  try {
    const raw = readFileSync(path.join(DSH_HOME, '.credentials.yaml'), 'utf8')
    for (const n of ['CUSTOM_BAILIAN_API_KEY', 'DASHSCOPE_API_KEY', 'BAILIAN_API_KEY', 'QWEN_API_KEY']) {
      const m = new RegExp(`^\\s*${n}:\\s*["']?([^\\s"']+)`, 'm').exec(raw)
      if (m) return m[1].trim()
    }
  } catch { /* ignore */ }
  return ''
}

const zh = (locale) => !String(locale ?? 'zh').startsWith('en')

function fmtSize(bytes) {
  if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(1) + 'GB'
  if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + 'MB'
  return Math.round(bytes / 1024) + 'KB'
}

function fmtTime(ts) {
  const d = new Date(ts)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

async function scanRecent(limit = 5) {
  const out = []
  for (const dir of new Set(SCAN_DIRS)) {
    let names = []
    try { names = await readdir(dir) } catch { continue }
    for (const n of names) {
      if (!VIDEO_EXT.test(n)) continue
      const full = path.join(dir, n)
      try {
        const st = await stat(full)
        if (!st.isFile() || st.size < 200 * 1024) continue
        out.push({ path: full, name: n, size: st.size, mtime: st.mtimeMs })
      } catch { /* ignore */ }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime)
  const top = out.slice(0, limit)
  await Promise.all(top.map(async (v) => { v.dur = await probeDuration(v.path) }))
  return top
}

function probeDuration(file) {
  return new Promise((resolve) => {
    const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file])
    let s = ''
    p.stdout.on('data', (d) => { s += d })
    p.on('error', () => resolve(0))
    p.on('close', () => resolve(Number.parseFloat(s.trim()) || 0))
  })
}

function ffmpeg(args) {
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', ...args])
    p.on('error', () => resolve(false))
    p.on('close', (code) => resolve(code === 0))
  })
}

async function compress(src, targetBytes, seconds) {
  const tmp = path.join(tmpdir(), `vidlook-${Date.now()}-${Math.random().toString(16).slice(2)}.mp4`)
  const ladder = [['480', '28'], ['360', '32'], ['240', '34'], ['240', '38']]
  for (const [h, crf] of ladder) {
    const args = ['-i', src, '-vf', `scale=-2:${h}`, '-c:v', 'libx264', '-crf', crf,
      '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '48k', tmp]
    if (seconds) args.unshift(...['-t', String(seconds)])
    const ok = await ffmpeg(args)
    if (!ok) continue
    try {
      const buf = await readFile(tmp)
      if (buf.length <= targetBytes) return { buf, file: tmp }
    } catch { /* ignore */ }
  }
  try { await unlink(tmp) } catch { /* ignore */ }
  return null
}

async function callModel({ key, model, base64, mime, question, signal }) {
  const body = {
    model,
    messages: [{
      role: 'user',
      content: [
        { type: 'video_url', video_url: { url: `data:${mime};base64,${base64}` } },
        { type: 'text', text: question },
      ],
    }],
    max_tokens: 2500,
  }
  const res = await fetch(BASE, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(String(data?.error?.message ?? `HTTP ${res.status}`).slice(0, 160))
  const u = data?.usage ?? {}
  const d = u?.prompt_tokens_details ?? {}
  return {
    text: data?.choices?.[0]?.message?.content ?? '',
    tokens: u.total_tokens ?? 0,
    videoTokens: d.video_tokens ?? 0,
    audioTokens: d.audio_tokens ?? 0,
  }
}

async function analyseFile(file, mode, key, push, locale) {
  const L = zh(locale)
  const mime = 'video/mp4'
  const size = (await stat(file)).size
  const dur = await probeDuration(file)
  if (!dur) {
    push({ hint: L ? '这个文件读不出时长，可能不是视频' : 'Not a readable video' })
    return
  }
  if (dur > MAX_DURATION) {
    push({ hint: L ? '视频超过 1 小时，官方上限看不了' : 'Over the 1-hour limit' })
    return
  }

  const model = mode === 'hear' ? MODEL_HEAR : MODEL_SEE
  const question = L ? (mode === 'hear' ? ASK_HEAR : ASK_SEE) : 'Describe this video in detail, in order.'

  // 整个文件够小就整段发
  if (size * 4 / 3 <= MAX_B64) {
    push({ hint: L ? `正在看（${dur.toFixed(0)} 秒视频）` : 'Watching…' })
    const buf = await readFile(file)
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), CALL_TIMEOUT_MS)
    try {
      const r = await callModel({ key, model, base64: buf.toString('base64'), mime, question, signal: ac.signal })
      push({ hint: L ? '看好了' : 'Done', answer: r.text.slice(0, 12000), meta: buildMeta(r, dur) })
    } catch (e) {
      push({ hint: String(e.message ?? e).slice(0, 160) })
      throw e
    } finally { clearTimeout(t) }
    return
  }

  // 太大：按段处理
  const segs = Math.ceil(dur / SEGMENT_SECONDS)
  const answers = []
  for (let i = 0; i < segs; i += 1) {
    const start = i * SEGMENT_SECONDS
    push({ hint: L ? `正在看第 ${i + 1}/${segs} 段（共 ${Math.round(dur)} 秒）` : `Watching part ${i + 1}/${segs}` })
    const clip = path.join(tmpdir(), `vidlook-seg-${Date.now()}-${i}.mp4`)
    try {
      await ffmpeg(['-ss', String(start), '-t', String(SEGMENT_SECONDS), '-i', file, '-c', 'copy', clip])
      let prepared = null
      const st = await stat(clip).catch(() => null)
      if (st && st.size * 4 / 3 <= MAX_B64) {
        prepared = { buf: await readFile(clip), file: clip }
      } else {
        prepared = await compress(clip, MAX_B64, SEGMENT_SECONDS)
      }
      if (!prepared) { answers.push(`${i + 1}. （这一段压不到 10MB，跳过）`); continue }
      const ac = new AbortController()
      const t = setTimeout(() => ac.abort(), CALL_TIMEOUT_MS)
      const r = await callModel({ key, model, base64: prepared.buf.toString('base64'), mime, question, signal: ac.signal })
      clearTimeout(t)
      const t0 = Math.floor(start / 60)
      const t1 = Math.floor((start + SEGMENT_SECONDS) / 60)
      answers.push(`【第 ${i + 1} 段 · ${t0}–${t1} 分钟】\n${r.text.trim()}`)
      if (prepared.file && prepared.file !== clip) { try { await unlink(prepared.file) } catch { /* ignore */ } }
    } catch (e) {
      answers.push(`【第 ${i + 1} 段】出错：${String(e.message ?? e).slice(0, 80)}`)
    } finally {
      try { await unlink(clip) } catch { /* ignore */ }
    }
  }
  const allFailed = answers.length > 0 && answers.every((a) => a.includes('出错'))
  push({
    hint: allFailed
      ? (L ? '没看成：视频太大，压不进 10MB' : 'Failed: could not fit under 10MB')
      : (L ? `看好了（分 ${segs} 段）` : 'Done'),
    answer: answers.join('\n\n').slice(0, 12000),
    meta: `${segs} 段 · 约 ${Math.round(dur)} 秒`,
  })
}

function buildMeta(r, dur) {
  const parts = [`共 ${r.tokens} tokens`]
  if (r.videoTokens) parts.push(`画面 ${r.videoTokens}`)
  if (r.audioTokens) parts.push(`声音 ${r.audioTokens}`)
  return `${Math.round(dur)} 秒 · ${parts.join(' · ')}`
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    async function run(scope, file, locale) {
      const key = keyOf(scope)
      if (busy.has(key)) return { toast: zh(locale) ? '上一段还在看' : 'Still busy' }
      const apiKey = readKey()
      if (!apiKey) return { toast: zh(locale) ? '缺百炼 API Key，见说明' : 'Missing Bailian API key' }
      const push = (d) => listeners.get(key)?.(d)
      busy.add(key)
      runChain(scope, file, apiKey, push, locale).finally(() => busy.delete(key))
      return { patch: { hint: zh(locale) ? '开工了，稍等…' : 'Working…' } }
    }

    async function runChain(scope, file, apiKey, push, locale) {
      const mode = modes.get(keyOf(scope)) ?? 'see'
      try {
        await analyseFile(file, mode, apiKey, push, locale)
      } catch (e) {
        push({ hint: (zh(locale) ? '没看成：' : 'Failed: ') + String(e?.message ?? e).slice(0, 120) })
      }
    }

    ctx.dshGo.panel('vidlook', {
      view: (scope, caps) => {
        const L = zh(caps.locale)
        const canPick = (caps.features ?? []).includes('files')
        return {
          type: 'stack',
          title: '看视频',
          children: [
            {
              type: 'options',
              id: 'mode',
              options: [
                { label: L ? '看画面' : 'Visual', value: 'see' },
                { label: L ? '画面+声音' : 'Visual+audio', value: 'hear' },
              ],
              selected: ['see'],
            },
            { type: 'text', text: L ? '最近视频（相册/下载，点一条开始）' : 'Recent videos', tone: 'muted' },
            { type: 'list', items: { $: 'data.recent' } },
            { type: 'callout', text: { $: 'data.hint' }, tone: 'info' },
            { type: 'keyValue', items: [['用量', { $: 'data.meta' }]] },
            { type: 'text', text: { $: 'data.answer' } },
            ...(canPick
              ? [{ type: 'actions', items: [{ label: L ? '选其他文件' : 'Pick file', action: 'pickFile' }] }]
              : []),
            {
              type: 'text',
              text: '个人分享，非官方；走你自己的百炼账号并自行承担费用，用途请自行判断。建议/反馈：抖音 @yuan71242',
              tone: 'muted',
            },
          ],
        }
      },
      data: async (scope, emit) => {
        const key = keyOf(scope)
        listeners.set(key, emit)
        const keyOk = Boolean(readKey())
        const recent = await scanRecent(5)
        emit({
          hint: keyOk ? '选一条视频开始；看画面约 20–90 秒' : '没找到百炼 API Key：写进 ~/.dsh/.credentials.yaml 的 CUSTOM_BAILIAN_API_KEY',
          meta: '—',
          answer: '',
          recent: recent.map((v) => ({
            title: v.name,
            subtitle: `${v.dur ? Math.round(v.dur) + ' 秒 · ' : ''}${fmtSize(v.size)} · ${fmtTime(v.mtime)}`,
            icon: 'video-file',
            action: { id: 'run', args: { path: v.path } },
          })),
        })
        return () => listeners.delete(key)
      },
      actions: {
        mode: (scope, event) => {
          modes.set(keyOf(scope), event?.value === 'hear' ? 'hear' : 'see')
          return { patch: { hint: event?.value === 'hear' ? '已选：画面+声音' : '已选：看画面' } }
        },
        run: (scope, event) => run(scope, String(event?.args?.path ?? ''), event.locale),
        pickFile: (scope) => ({ type: 'pickFile', action: 'picked', maxFiles: 1 }),
        picked: async (scope, event) => {
          const v = event?.value ?? {}
          if (v.status !== 'selected' || !v.files?.length) return { toast: zh(event.locale) ? '没选到视频' : 'No video' }
          const dir = await mkdtemp(path.join(tmpdir(), 'vidlook-'))
          const file = path.join(dir, 'clip.mp4')
          try {
            await writeFile(file, Buffer.from(await ctx.dshGo.readPickedFile(v.files[0].handle)))
            return await run(scope, file, event.locale)
          } catch (e) {
            return { toast: (zh(event.locale) ? '没看成：' : 'Failed: ') + String(e?.message ?? e).slice(0, 60) }
          }
        },
      },
    })
  })
}
