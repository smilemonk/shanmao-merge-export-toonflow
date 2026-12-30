export interface Stream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  sample_aspect_ratio?: string;
  r_frame_rate?: string;
  time_base?: string;
  field_order?: string;
  profile?: string;
  level?: number;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  color_range?: string;
  sample_rate?: string | number;
  channels?: number;
  channel_layout?: string;
  sample_fmt?: string;
  disposition?: { attached_pic?: number };
  side_data_list?: { rotation?: number }[];
  tags?: { rotate?: string };
}

export type MediaProbe = { streams?: Stream[]; format?: { duration?: string | number } };

/** time_base 形如 "1/15360"，返回每秒刻度数；解析不了返回 NaN */
export function ticksPerSecond(timeBase: string | undefined) {
  const match = (timeBase ?? "").match(/^(\d+)\/(\d+)$/);
  return match ? Number(match[2]) / Number(match[1]) : NaN;
}

/** "30/1" → "30fps"，"30000/1001" → "29.97fps"；解析不了或速率未知（0/0）返回空串 */
export function fpsLabel(rate: string | undefined) {
  const match = (rate ?? "").match(/^(\d+)\/(\d+)$/);
  if (!match) return "";
  const fps = Number(match[1]) / Number(match[2]);
  return Number.isFinite(fps) && fps > 0 ? `${Number.isInteger(fps) ? fps : fps.toFixed(2)}fps` : "";
}

const HDR_TRANSFERS = ["smpte2084", "arib-std-b67"];

export function inspectMedia(data: MediaProbe) {
  const streams = data.streams ?? [];
  const videos = streams.filter(stream => stream.codec_type === "video");
  const audios = streams.filter(stream => stream.codec_type === "audio");
  const pictures = videos.filter(stream => stream.disposition?.attached_pic);
  const video = videos.find(stream => !stream.disposition?.attached_pic);
  const audio = audios[0];
  const duration = Number(data.format?.duration);
  if (!video || videos.length - pictures.length > 1 || audios.length > 1) {
    throw new Error("只支持一条视频轨和至多一条音轨，暂不合并带多画面或多音轨的文件");
  }
  if (!video.codec_name || !video.width || !video.height || !video.time_base || !Number.isFinite(duration) || duration <= 0) {
    throw new Error("无法确认视频编码参数或时长");
  }
  if (audio && (!audio.codec_name || !Number(audio.sample_rate) || !audio.channels || !audio.time_base)) {
    throw new Error("无法确认音频编码参数");
  }
  const rawRotation = Number(video.side_data_list?.find(entry => entry.rotation !== undefined)?.rotation ?? video.tags?.rotate ?? 0);
  const rotation = ((Math.round(Number.isFinite(rawRotation) ? rawRotation : 0) % 360) + 360) % 360;
  const sar = video.sample_aspect_ratio === "N/A" || !video.sample_aspect_ratio ? "1:1" : video.sample_aspect_ratio;
  const hdr = HDR_TRANSFERS.includes(video.color_transfer ?? "");
  // 画面码流的完整身份：参数不同就弹窗让人选；也用来确认无损处理后画面参数没变
  const videoKey = JSON.stringify([video.codec_name, video.width, video.height, sar, video.pix_fmt, video.profile, rotation, hdr, video.field_order, video.r_frame_rate]);
  // 封面图、字幕、时间码等额外轨道会让各段流布局不一致，需要无损重封装剔除
  const extraStreams = streams.length !== videos.length + audios.length || pictures.length > 0;
  const fps = fpsLabel(video.r_frame_rate);
  const label = `${video.width}x${video.height} · ${video.codec_name}${video.profile ? ` ${video.profile}` : ""}`
    + `${video.pix_fmt !== "yuv420p" ? ` ${video.pix_fmt}` : ""}${hdr ? " HDR" : ""}${rotation ? ` 旋转 ${rotation}°` : ""}${fps ? ` · ${fps}` : ""}`;
  return { duration, video, audio, rotation, sar, hdr, videoKey, videoIndex: videos.indexOf(video), extraStreams, label };
}

export type Profile = ReturnType<typeof inspectMedia>;

export interface Group<T = undefined> { key: string; label: string; count: number; seconds: number; value?: T }

/** 按画面参数分组（分辨率、编码、帧率、像素格式等全部码流参数），段数多的在前 */
export function videoGroups(profiles: Profile[]): Group<Profile>[] {
  const groups = new Map<string, Group<Profile> & { value: Profile }>();
  for (const profile of profiles) {
    const group = groups.get(profile.videoKey) ?? { key: profile.videoKey, label: profile.label, count: 0, seconds: 0, value: profile };
    group.count++;
    group.seconds += profile.duration;
    groups.set(profile.videoKey, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.seconds - a.seconds);
}

export interface AudioTarget { sampleRate: number; channels: number }

const channelName = (channels: number) => channels === 1 ? "单声道" : channels === 2 ? "立体声" : `${channels} 声道`;

/** 按编码、采样率、声道给有音轨的片段分组，段数多的在前；原样拼接时参数不同会被按错误速度播放 */
export function audioGroups(profiles: Profile[]): Group<AudioTarget>[] {
  const groups = new Map<string, Group<AudioTarget> & { value: AudioTarget }>();
  for (const { audio, duration } of profiles) {
    if (!audio) continue;
    const value = { sampleRate: Number(audio.sample_rate), channels: audio.channels! };
    const key = JSON.stringify([audio.codec_name, audio.profile, value.sampleRate, value.channels]);
    const group = groups.get(key) ?? { key, label: `${audio.codec_name} ${value.sampleRate / 1000}kHz ${channelName(value.channels)}`, count: 0, seconds: 0, value };
    group.count++;
    group.seconds += duration;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.seconds - a.seconds);
}

/** AAC-LC、采样率、声道与目标一致，且时间基是 MP4 常见的 1/采样率，才可原样拼接 */
export function audioAligned(profile: Profile, target: AudioTarget) {
  const { audio } = profile;
  return Boolean(audio && audio.codec_name === "aac" && audio.profile === "LC"
    && Number(audio.sample_rate) === target.sampleRate && audio.channels === target.channels
    && ticksPerSecond(audio.time_base) === target.sampleRate);
}

/**
 * 各段的差异：视频参数分组、音频参数分组、无声段数，以及视频/音频各自的时间基是否一致。
 * 视频时间基和音频时间基本来就不相等（如 1/15360 与 1/48000），必须分开比，否则有任何音轨都会被误判为不同
 */
export function differences(profiles: Profile[]) {
  const videoTicks = new Set<number>();
  const audioTicks = new Set<number>();
  let silent = 0;
  for (const { video, audio } of profiles) {
    videoTicks.add(ticksPerSecond(video.time_base));
    if (audio) audioTicks.add(ticksPerSecond(audio.time_base)); else silent++;
  }
  return {
    videos: videoGroups(profiles),
    audios: audioGroups(profiles),
    timeBase: videoTicks.size > 1 || audioTicks.size > 1,
    silent,
  };
}

/** 画面处理目标：undefined = 原样不动；ticks = 无损对齐时间基；key = 统一到这一档 */
export interface VideoTarget { key?: string; codec?: string; ticks: number; base: Profile }

/** 时间基准取第一段；太粗（每秒不足 600 刻度）时改用 90000，避免其他帧率对不准 */
export function videoTarget(first: Profile, group?: Group<Profile>): VideoTarget {
  const base = group?.value ?? first;
  const ticks = ticksPerSecond(base.video.time_base);
  return { key: group?.key, codec: group ? base.video.codec_name : undefined, ticks: ticks >= 600 ? ticks : 90000, base };
}

export type VideoStep = "copy" | "remux" | "transcode";
export type AudioStep = "copy" | "encode" | "silence" | "none";
export type Plan = { video: VideoStep; audio: AudioStep };

/** 按人选定的目标决定每段要做什么：目标为空就什么都不动 */
export function planSegment(profile: Profile, video: VideoTarget | undefined, audio: AudioTarget | undefined): Plan {
  return {
    video: !video ? "copy"
      : video.key && profile.videoKey !== video.key ? "transcode"
      : ticksPerSecond(profile.video.time_base) !== video.ticks || profile.extraStreams ? "remux" : "copy",
    audio: !audio ? "none" : !profile.audio ? "silence" : audioAligned(profile, audio) ? "copy" : "encode",
  };
}

export function unchanged(plan: Plan) {
  return plan.video === "copy" && (plan.audio === "copy" || plan.audio === "none");
}

export function stepLabel(plan: Plan) {
  if (plan.video === "transcode") return "转码画面";
  if (plan.audio === "silence") return "补静音";
  if (plan.audio === "encode") return "只处理音频";
  return "无损重封装";
}

/** 成片说明 */
export function summarize(plans: Plan[]) {
  const count = (test: (plan: Plan) => boolean) => plans.filter(test).length;
  const items: [number, string][] = [
    [count(plan => plan.video === "transcode"), "段转码画面"],
    [count(plan => plan.video !== "transcode" && plan.audio === "encode"), "段只处理音频"],
    [count(plan => plan.video !== "transcode" && plan.audio === "silence"), "段补静音"],
    [count(plan => plan.video === "remux" && (plan.audio === "copy" || plan.audio === "none")), "段无损重封装"],
  ].filter(([count]) => count) as [number, string][];
  if (!items.length) return "零处理，全部原样拼接";
  const rest = count(unchanged);
  return `${items.map(([count, label]) => `${count} ${label}`).join("、")}${rest ? `，其余 ${rest} 段原样` : ""}`;
}

/** 成片里各种分辨率各有几段，用于如实告知 */
export function resolutionSummary(profiles: Profile[]) {
  const groups = new Map<string, number>();
  for (const { video } of profiles) {
    const key = `${video.width}x${video.height}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const list = [...groups].map(([label, count]) => `${label} ×${count}`);
  return list.length > 1 ? list.join("、") : "";
}

/** 处理后的段（或成片首段）核验：画面参数不变（转码的除外），时间基、音轨达到选定目标 */
export function processedOk(before: Profile, after: Profile, plan: Plan, video: VideoTarget | undefined, audio: AudioTarget | undefined) {
  const picture = plan.video === "transcode"
    ? Boolean(video?.codec && after.video.codec_name === video.codec && after.video.width === video.base.video.width && after.video.height === video.base.video.height)
    : after.videoKey === before.videoKey;
  return picture && (!video || ticksPerSecond(after.video.time_base) === video.ticks)
    && (!video || plan.video === "copy" || !after.extraStreams)
    && (!audio || audioAligned(after, audio));
}

const X264_PROFILES = { "Constrained Baseline": "baseline", Baseline: "baseline", Main: "main", High: "high" };
const VIDEO_ENCODERS = { h264: "libx264", hevc: "libx265" };

/** 把该段达到选定目标所需的 ffmpeg 输出参数；没有选转码时视频流始终 copy */
export function alignmentOptions(profile: Profile, plan: Plan, target: { video?: VideoTarget; audio?: AudioTarget }) {
  const { video } = target;
  const options = [`-map 0:v:${profile.videoIndex}`];
  if (plan.video === "transcode" && video) {
    const encoder = (VIDEO_ENCODERS as Record<string, string>)[video.codec ?? ""];
    const { width, height, profile: baseProfile, pix_fmt } = video.base.video;
    const x264Profile = (X264_PROFILES as Record<string, string | undefined>)[baseProfile ?? ""];
    const level = encoder === "libx264" ? x264Profile : "main";
    if (!encoder || pix_fmt !== "yuv420p" || !level) throw new Error("选定的基准档需是常见的 H.264 / H.265 8 位视频，才能转码对齐");
    if (video.base.hdr) throw new Error("HDR 基准档暂不支持转码对齐，请改选 SDR 档");
    if (profile.hdr) throw new Error("HDR 片段暂不支持对齐到 SDR 档");
    const scale = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
    const pad = `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
    options.push(`-vf ${scale},${pad},setsar=1`, "-c:v", encoder, "-crf 18", "-preset medium", "-pix_fmt yuv420p", "-profile:v", level);
    if (encoder === "libx265") options.push("-tag:v hvc1");
  } else options.push("-c:v copy");
  if (video) options.push("-video_track_timescale", String(video.ticks));
  const { audio } = target;
  if (!audio) options.push("-map 0:a:0?", "-c:a copy");
  else {
    const aac = ["-c:a aac", "-profile:a aac_low", "-b:a", audio.channels >= 2 ? "192k" : "128k", "-ar", String(audio.sampleRate), "-ac", String(audio.channels)];
    if (plan.audio === "silence") options.push("-map 1:a:0", ...aac);
    else options.push("-map 0:a:0", ...(plan.audio === "copy" ? ["-c:a copy"] : aac));
  }
  return options;
}

/** 8 kHz 单声道 16 位全零 PCM，足够短小；交给 ffmpeg 重采样成目标采样率和声道，静音重采样仍是静音 */
export function silenceWav(seconds: number) {
  const sampleRate = 8000;
  const dataBytes = Math.ceil(seconds * sampleRate) * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, dataBytes, true);
  return buffer;
}

export function workspacePath(path: string) {
  const normalized = path.replaceAll("\\", "/");
  if (/[\x00-\x1f\x7f:]/.test(normalized) || normalized.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("素材路径必须是工作区内的普通文件路径");
  }
  return normalized;
}

export function concatList(paths: string[], depth: number) {
  return paths.map(path => `file '${"../".repeat(depth)}${workspacePath(path).replaceAll("'", "'\\''")}'\n`).join("");
}

export function canvasFileName(path: string) {
  const name = path.split(/[\\/]/).at(-1)?.replace(/\.json$/i, "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .trim().replace(/[. ]+$/, "");
  const shortened = [...(name || "画布")].slice(0, 60).join("");
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(shortened) ? `_${shortened}` : shortened;
}
