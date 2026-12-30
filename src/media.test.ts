import { expect, test } from "bun:test";
import {
  alignmentOptions, audioAligned, audioGroups, canvasFileName, concatList, differences, fpsLabel, inspectMedia, planSegment,
  processedOk, resolutionSummary, silenceWav, summarize, unchanged, videoGroups, videoTarget, workspacePath, type Profile,
} from "./media";

const video = { codec_type: "video", codec_name: "h264", width: 1280, height: 720, pix_fmt: "yuv420p",
  time_base: "1/15360", r_frame_rate: "30/1", profile: "High", level: 40 };
const audio = { codec_type: "audio", codec_name: "aac", channels: 2, sample_rate: "48000", time_base: "1/48000", profile: "LC" };
type Stream = typeof video | typeof audio;
const probe = (streams: Stream[] = [video, audio]) => inspectMedia({ streams, format: { duration: 2 } });

test("画面按完整码流参数分组：分辨率、帧率、编码、profile 任何一项不同都算不同，才会弹窗", () => {
  const base = probe();
  expect(videoGroups([base, probe()])).toHaveLength(1);
  expect(videoGroups([base, probe([{ ...video, height: 768 }, audio])])).toHaveLength(2);
  expect(videoGroups([base, probe([{ ...video, r_frame_rate: "24/1" }, audio])])).toHaveLength(2);
  expect(videoGroups([base, probe([{ ...video, profile: "Main" }, audio])])).toHaveLength(2);
  expect(videoGroups([base, probe([{ ...video, codec_name: "hevc" }, audio])]).map(group => group.label)).toEqual([
    "1280x720 · h264 High · 30fps", "1280x720 · hevc High · 30fps"]);
  expect(probe([{ ...video, time_base: "1/90000" }, audio]).videoKey).toBe(base.videoKey);
  expect(probe([{ ...video, level: 51, color_range: "pc" }, audio]).videoKey).toBe(base.videoKey);
  expect(fpsLabel("30000/1001")).toBe("29.97fps");
  expect(fpsLabel("0/0")).toBe("");
});

test("音频按编码、采样率、声道分组；时间基差异单独检出，且视频与音频的时间基分开比", () => {
  const stereo = probe(), mono = probe([video, { ...audio, channels: 1 }]), silent = probe([video]);
  expect(audioGroups([stereo, stereo])).toHaveLength(1);
  expect(audioGroups([stereo, mono]).map(group => group.label)).toEqual(["aac 48kHz 立体声", "aac 48kHz 单声道"]);
  expect(audioGroups([stereo, mono])[0]).toMatchObject({ count: 1, value: { sampleRate: 48000, channels: 2 } });
  expect(audioGroups([silent, silent])).toEqual([]);
  expect(differences([stereo, stereo, probe()])).toEqual({ videos: expect.any(Array), audios: expect.any(Array), timeBase: false, silent: 0 });
  expect(differences([stereo, stereo]).videos).toHaveLength(1);
  expect(differences([stereo, stereo, probe()]).audios).toHaveLength(1);
  expect(differences([stereo, probe([video, { ...audio, time_base: "1/96000" }])]).timeBase).toBe(true);
  expect(differences([stereo, probe([{ ...video, time_base: "1/90000" }, audio])]).timeBase).toBe(true);
  expect(differences([silent, stereo]).silent).toBe(1);
  expect(audioAligned(probe(), { sampleRate: 48000, channels: 2 })).toBe(true);
  expect(audioAligned(probe([video, { ...audio, sample_rate: "44100", time_base: "1/44100" }]), { sampleRate: 48000, channels: 2 })).toBe(false);
});

test("回归：同一模型生成、带音轨、时长各异的素材完全一致，不得弹窗（视频时间基与音频时间基本来就不同）", () => {
  const clips = [3, 5, 10].map(duration => inspectMedia({ streams: [video, audio], format: { duration } }));
  const d = differences(clips);
  expect(d.videos).toHaveLength(1);
  expect(d.audios).toHaveLength(1);
  expect(d.timeBase).toBe(false);
  expect(d.silent).toBe(0);
  // 与 index.vue 的弹窗条件一致：没有任何选项就直接拼接
  const needsChoice = d.videos.length > 1 || d.audios.length > 1 || d.timeBase || (d.silent && d.audios.length > 0);
  expect(Boolean(needsChoice)).toBe(false);
  expect(clips.map(clip => planSegment(clip, undefined, undefined))).toEqual(clips.map(() => ({ video: "copy", audio: "none" })));
});

test("没有选择时什么都不动：画面、音频目标都为空则全部原样", () => {
  const odd = probe([{ ...video, height: 768, time_base: "1/90000" }, { ...audio, sample_rate: "44100", channels: 1 }]);
  expect(planSegment(odd, undefined, undefined)).toEqual({ video: "copy", audio: "none" });
  expect(unchanged(planSegment(odd, undefined, undefined))).toBe(true);
  expect(planSegment(probe([video]), undefined, undefined)).toEqual({ video: "copy", audio: "none" });
});

test("选了无损对齐时间基：视频 copy，只改时间基；选了统一到某档：其余段转码", () => {
  const first = probe(), odd = probe([{ ...video, time_base: "1/90000" }, audio]);
  const remux = videoTarget(first);
  expect(remux).toMatchObject({ key: undefined, ticks: 15360 });
  expect(planSegment(first, remux, undefined)).toEqual({ video: "copy", audio: "none" });
  expect(planSegment(odd, remux, undefined)).toEqual({ video: "remux", audio: "none" });
  const groups = videoGroups([first, probe([{ ...video, height: 768 }, audio])]);
  const unify = videoTarget(first, groups[0]);
  expect(unify).toMatchObject({ codec: "h264", ticks: 15360 });
  expect(planSegment(first, unify, undefined)).toEqual({ video: "copy", audio: "none" });
  expect(planSegment(probe([{ ...video, height: 768 }, audio]), unify, undefined)).toEqual({ video: "transcode", audio: "none" });
  expect(videoTarget(probe([{ ...video, time_base: "1/30" }, audio])).ticks).toBe(90000);
});

test("选了音频统一：参数不同的段只重编码音频，无声段补静音，画面不动", () => {
  const target = { sampleRate: 48000, channels: 2 };
  expect(planSegment(probe(), undefined, target)).toEqual({ video: "copy", audio: "copy" });
  expect(planSegment(probe([video, { ...audio, sample_rate: "44100", channels: 1, time_base: "1/44100" }]), undefined, target)).toEqual({ video: "copy", audio: "encode" });
  expect(planSegment(probe([video]), undefined, target)).toEqual({ video: "copy", audio: "silence" });
});

test("输出参数：未选转码时视频流始终 copy；音频原样则 copy，统一则重编码", () => {
  const first = probe();
  const options = (profile: Profile, plan: Parameters<typeof alignmentOptions>[1], target: Parameters<typeof alignmentOptions>[2]) =>
    alignmentOptions(profile, plan, target).join(" ");
  const encode = options(probe([video, { ...audio, sample_rate: "44100", channels: 1, time_base: "1/44100" }]), { video: "copy", audio: "encode" }, { audio: { sampleRate: 48000, channels: 2 } });
  expect(encode).toContain("-map 0:v:0 -c:v copy -map 0:a:0 -c:a aac -profile:a aac_low -b:a 192k -ar 48000 -ac 2");
  expect(encode).not.toContain("-video_track_timescale");
  const rawAudio = options(probe(), { video: "remux", audio: "none" }, { video: videoTarget(first) });
  expect(rawAudio).toContain("-c:v copy -video_track_timescale 15360 -map 0:a:0? -c:a copy");
  const silence = options(probe([video]), { video: "copy", audio: "silence" }, { audio: { sampleRate: 48000, channels: 2 } });
  expect(silence).toContain("-c:v copy -map 1:a:0 -c:a aac");
  expect(silence).not.toContain("-map 0:a");
  const groups = videoGroups([first, probe([{ ...video, height: 768 }, audio])]);
  const unify = videoTarget(first, groups[0]);
  const transcode = options(probe([{ ...video, height: 768 }, audio]), { video: "transcode", audio: "copy" }, { video: unify, audio: { sampleRate: 48000, channels: 2 } });
  expect(transcode).toContain("-vf scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1");
  expect(transcode).toContain("-c:v libx264 -crf 18 -preset medium -pix_fmt yuv420p -profile:v high -video_track_timescale 15360 -map 0:a:0 -c:a copy");
  const hevc = options(probe([{ ...video, height: 768 }, audio]), { video: "transcode", audio: "none" },
    { video: videoTarget(first, videoGroups([probe([{ ...video, codec_name: "hevc" }, audio]), probe([{ ...video, height: 768 }, audio])])[0]) });
  expect(hevc).toContain("-c:v libx265 -crf 18 -preset medium -pix_fmt yuv420p -profile:v main -tag:v hvc1");
  expect(() => options(probe(), { video: "transcode", audio: "none" }, { video: videoTarget(first, videoGroups([probe([{ ...video, codec_name: "av1" }, audio])])[0]) })).toThrow("8 位视频");
  expect(() => options(probe([{ ...video, color_transfer: "smpte2084" }, audio]), { video: "transcode", audio: "none" }, { video: unify })).toThrow("HDR 片段");
});

test("处理后的核验：无损处理画面参数必须与处理前完全一致", () => {
  const first = probe();
  const remux = videoTarget(first);
  const odd = probe([{ ...video, time_base: "1/90000" }, audio]);
  const fixed = probe();
  expect(processedOk(odd, fixed, { video: "remux", audio: "none" }, remux, undefined)).toBe(true);
  expect(processedOk(odd, odd, { video: "remux", audio: "none" }, remux, undefined)).toBe(false);
  expect(processedOk(odd, probe([{ ...video, height: 768 }, audio]), { video: "remux", audio: "none" }, remux, undefined)).toBe(false);
  expect(processedOk(odd, odd, { video: "copy", audio: "none" }, undefined, undefined)).toBe(true);
  const groups = videoGroups([first, probe([{ ...video, height: 768 }, audio])]);
  const unify = videoTarget(first, groups[0]);
  expect(processedOk(probe([{ ...video, height: 768 }, audio]), first, { video: "transcode", audio: "none" }, unify, undefined)).toBe(true);
  expect(processedOk(probe([{ ...video, height: 768 }, audio]), probe([{ ...video, height: 768 }, audio]), { video: "transcode", audio: "none" }, unify, undefined)).toBe(false);
  expect(processedOk(first, probe(), { video: "copy", audio: "encode" }, undefined, { sampleRate: 48000, channels: 2 })).toBe(true);
});

test("成片说明如实反映做了什么", () => {
  expect(summarize([{ video: "copy", audio: "copy" }, { video: "copy", audio: "none" }])).toBe("零处理，全部原样拼接");
  expect(summarize([
    { video: "transcode", audio: "copy" }, { video: "copy", audio: "encode" }, { video: "copy", audio: "encode" },
    { video: "remux", audio: "silence" }, { video: "remux", audio: "copy" }, { video: "copy", audio: "copy" },
  ])).toBe("1 段转码画面、2 段只处理音频、1 段补静音、1 段无损重封装，其余 1 段原样");
  expect(resolutionSummary([probe(), probe(), probe([{ ...video, width: 1344, height: 768 }, audio])])).toBe("1280x720 ×2、1344x768 ×1");
  expect(resolutionSummary([probe(), probe()])).toBe("");
});

test("静音 WAV 是合法的 8 kHz 单声道 16 位 PCM，数据区全零", () => {
  const wav = silenceWav(1.5);
  const view = new DataView(wav);
  const text = (offset: number, length: number) => String.fromCharCode(...new Uint8Array(wav, offset, length));
  expect(text(0, 4)).toBe("RIFF");
  expect(text(8, 4)).toBe("WAVE");
  expect(text(12, 4)).toBe("fmt ");
  expect(text(36, 4)).toBe("data");
  expect(view.getUint32(4, true)).toBe(36 + 24000);
  expect(view.getUint16(20, true)).toBe(1);
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint32(24, true)).toBe(8000);
  expect(view.getUint32(28, true)).toBe(16000);
  expect(view.getUint16(32, true)).toBe(2);
  expect(view.getUint16(34, true)).toBe(16);
  expect(view.getUint32(40, true)).toBe(24000);
  expect(wav.byteLength).toBe(44 + 24000);
  expect(new Uint8Array(wav, 44).every(byte => byte === 0)).toBe(true);
});

test("防止清单注入，正常保留中文、空格和引号", () => {
  expect(concatList(["assets/段 1's.mp4"], 4)).toBe("file '../../../../assets/段 1'\\''s.mp4'\n");
  for (const path of ["assets/../test.mp4", "/etc/passwd", "https://example.test/a.mp4", "a\nfile b"]) {
    expect(() => workspacePath(path)).toThrow("工作区");
  }
  expect(canvasFileName("工作/第一集.json")).toBe("第一集");
  expect(canvasFileName("..")).toBe("画布");
});
