<template>
  <nodeSkeleton v-bind="nodeProps" class="shanmao-merge-export">
    <!-- nowheel/nopan：面板上的滚轮留给列表滚动，拖拽不平移画布；交互控件加 nodrag 防止拖动节点 -->
    <div class="mergeExport nopan nowheel" :class="{ resized }" @dblclick.stop>
      <!-- 头部统计 + 全选 -->
      <div class="headRow">
        <span class="headMain">
          <b>{{ readyList.length }}</b> 个视频 · 已选 <b>{{ checkedIds.length }}</b> 个
        </span>
        <label class="opt nodrag">
          <input type="checkbox" :checked="allReadyChecked" @change="toggleAll" />
          <span>全选</span>
        </label>
      </div>
      <div class="hintLine">按名称顺序合并</div>

      <!-- 视频清单 -->
      <div class="list nodrag" :style="listMaxStyle">
        <div v-if="!videoNodes.length" class="empty">这张画布上没有带视频输出的节点</div>
        <div
          v-for="(item, idx) in videoNodes"
          :key="item.id"
          class="row"
          :class="{ off: !item.url }"
        >
          <input
            class="ck"
            type="checkbox"
            :disabled="!item.url"
            :checked="checkedSet.has(item.id)"
            @change="toggle(item.id)"
          />
          <span class="idx">{{ idx + 1 }}</span>
          <span class="nm" :title="item.title">{{ item.label }}</span>
          <span class="st" :class="{ ok: item.url }">{{ item.url ? formatDur(item.duration) : "未生成" }}</span>
        </div>
      </div>

      <!-- 进度条 -->
      <div v-if="phase === 'merging' || phase === 'probing'" class="bar">
        <i :style="{ width: `${progress}%` }"></i>
      </div>

      <!-- 操作区 -->
      <div class="footRow">
        <button
          class="runBtn nodrag"
          type="button"
          :disabled="busy || checkedReady.length < 2"
          @click.stop="runMerge(checkedReady.map(v => v.id))"
        >
          {{ phase === "probing" ? "预检中…" : phase === "merging" ? "合并中…" : checkedReady.length < 2 ? `勾选至少 2 个（当前 ${checkedReady.length}）` : `合并导出 ${checkedReady.length} 个` }}
        </button>
        <button v-if="busy" class="stopBtn nodrag" type="button" @click.stop="stopRun">停止</button>
      </div>

      <!-- 状态 -->
      <div v-if="statusMsg" class="status" :class="{ err: phase === 'error' }">{{ statusMsg }}</div>

      <!-- 结果预览 -->
      <video v-if="previewUrl && phase !== 'merging'" class="preview nodrag" controls :src="previewUrl" @pointerdown.stop></video>
    </div>

    <!-- 片段参数不一致时弹窗让人选：列出差异和每个选项的后果，不预选任何项 -->
    <Teleport to="body">
      <dialog ref="dialog" class="meDialog" aria-label="片段参数不一致，请选择处理方式" @cancel.prevent="cancelChoice" @click.self="cancelChoice">
        <div v-if="choice" class="meBody">
          <strong class="meTitle">片段参数不一致，需要你来决定怎么处理</strong>
          <p class="meLead">每一项都选一个才会执行；选「原样」就一个字节都不动。</p>

          <section v-if="choice.video.options.length" class="meSection">
            <h4>画面</h4>
            <ul class="meFacts">
              <li v-for="g in choice.video.groups" :key="g.label">{{ g.label }}：{{ g.count }} 段</li>
              <li v-if="choice.video.timeBase">时间基不同的段：{{ choice.video.timeBase }} 段（只影响计时，不影响画质）</li>
            </ul>
            <label v-for="o in choice.video.options" :key="o.id" class="meOption" :class="{ picked: picked.video === o.id, off: o.disabled }">
              <input v-model="picked.video" type="radio" name="meVideo" :value="o.id" :disabled="o.disabled" />
              <span>{{ o.label }}<small v-if="o.note">{{ o.note }}</small></span>
            </label>
          </section>

          <section v-if="choice.audio.options.length" class="meSection">
            <h4>音频</h4>
            <ul class="meFacts">
              <li v-for="g in choice.audio.groups" :key="g.label">{{ g.label }}：{{ g.count }} 段</li>
            </ul>
            <label v-for="o in choice.audio.options" :key="o.id" class="meOption" :class="{ picked: picked.audio === o.id, off: o.disabled }">
              <input v-model="picked.audio" type="radio" name="meAudio" :value="o.id" :disabled="o.disabled" />
              <span>{{ o.label }}<small v-if="o.note">{{ o.note }}</small></span>
            </label>
          </section>

          <div class="meActions">
            <button type="button" class="meCancel" @click="cancelChoice">取消</button>
            <button type="button" class="meGo" :disabled="!ready" @click="confirmChoice">开始合并</button>
          </div>
        </div>
      </dialog>
    </Teleport>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useVueFlow } from "@vue-flow/core";
import { nodeSkeleton, useNode, z } from "@toonflow/nodes-scaffold/runtime";
import { useNodePersistence } from "@toonflow/nodes-scaffold/nodeDocument";
import type { BrowserFfmpegFactory } from "@toonflow/nodes-scaffold/nodeFfmpeg";
import type { Node as FlowNode } from "@vue-flow/core";
import {
  alignmentOptions, audioGroups, canvasFileName, concatList, inspectMedia, planSegment, processedOk, resolutionSummary,
  silenceWav, stepLabel, summarize, timeBases, unchanged, videoGroups, videoTarget, workspacePath,
  type AudioTarget, type Group, type Profile,
} from "./media";
import { isNameCollision, publishExport } from "./publish";

defineOptions({
  inheritAttrs: false,
  handles: [{ id: "video", type: "source", dataType: "VIDEO", label: "合并成片" }],
});

const { id: selfId, node, nodeProps, outputs, nodeTools, nodeEvent, files, ffmpeg: loadFfmpeg } = useNode({
  label: "合并导出视频",
  outputs: { video: { dataType: "VIDEO", value: undefined } },
});

const flow = useVueFlow();
const getPersistence = useNodePersistence();
const durations = shallowRef(new Map<string, number>());
const collator = new Intl.Collator("zh-Hans-CN", { numeric: true });

/* ---------------- 画布视频节点扫描 ---------------- */

interface VideoItem {
  id: string;
  label: string;
  url: string | null;
  mimeType: string;
  title: string;
  duration: number | null;
}

function findVideoOutput(node: FlowNode): { url: string; mimeType: string } | null {
  const outs = (node.data as Record<string, unknown> | undefined)?.outputs;
  if (!outs || typeof outs !== "object") return null;
  for (const v of Object.values(outs as Record<string, unknown>)) {
    const o = v as { dataType?: string; value?: { url?: string; mimeType?: string } } | null;
    if (o && o.dataType === "VIDEO" && o.value?.url) {
      return { url: String(o.value.url), mimeType: String(o.value.mimeType ?? "video/mp4") };
    }
  }
  return null;
}

/** 端口声明里有 VIDEO 输出的才算视频节点（未生成也列出，图片/文本/音频不进清单） */
function hasVideoPort(flowNode: FlowNode): boolean {
  const handles = (flowNode.data as Record<string, unknown> | undefined)?.handles;
  if (!Array.isArray(handles)) return false;
  return handles.some(h => {
    const hh = h as { type?: string; dataType?: string | string[] };
    if (hh.type !== "source") return false;
    const dt = hh.dataType;
    return Array.isArray(dt) ? dt.includes("VIDEO") : dt?.split(",").some(value => value.trim() === "VIDEO");
  });
}

const videoNodes = computed<VideoItem[]>(() => {
  const list: VideoItem[] = [];
  for (const n of flow.getNodes.value ?? []) {
    if (n.id === selfId) continue;
    // 排除其它无损合并节点（避免把上一次合并结果再次并进来）
    if (/mergeexport/i.test(String(n.type ?? ""))) continue;
    if (!hasVideoPort(n)) continue;
    const out = findVideoOutput(n);
    const label = String((n.data as Record<string, unknown> | undefined)?.label ?? n.label ?? n.id);
    list.push({
      id: String(n.id),
      label,
      url: out?.url ?? null,
      mimeType: out?.mimeType ?? "video/mp4",
      title: out?.url ?? "尚未生成输出",
      duration: out ? durations.value.get(out.url) ?? null : null,
    });
  }
  return list.sort((a, b) => collator.compare(a.label, b.label) || a.id.localeCompare(b.id));
});

const readyList = computed(() => videoNodes.value.filter(v => v.url));
const checkedSet = ref<Set<string>>(new Set());
// 默认勾选全部已生成的视频节点；新生成/新出现的节点自动补勾
const knownIds = new Set<string>();
function syncDefaultChecks() {
  const existing = new Set(videoNodes.value.map(item => item.id));
  const next = new Set([...checkedSet.value].filter(id => existing.has(id)));
  for (const id of knownIds) if (!existing.has(id)) knownIds.delete(id);
  for (const item of readyList.value) {
    if (knownIds.has(item.id)) continue;
    knownIds.add(item.id);
    next.add(item.id);
  }
  checkedSet.value = next;
}
syncDefaultChecks();
watch(() => videoNodes.value.map(item => [item.id, Boolean(item.url)]), syncDefaultChecks);

const checkedIds = computed(() => readyList.value.filter(v => checkedSet.value.has(v.id)).map(v => v.id));
const checkedReady = computed(() => readyList.value.filter(v => checkedSet.value.has(v.id)));
const allReadyChecked = computed(() => readyList.value.length > 0 && readyList.value.every(v => checkedSet.value.has(v.id)));

/* ---------------- 尺寸自适应 ---------------- */

// 用户拖拽调整过节点高度后（node.style.height 有值），清单改为撑满剩余空间
const resized = computed(() => {
  const style = (node as unknown as { style?: unknown })?.style;
  const s = typeof style === "function" ? undefined : style;
  return Boolean(s && typeof s === "object" && (s as { height?: unknown }).height);
});

// 未手动调整时：初始高度随条目数适度增长（至少 10 行全部可见），封顶 ~20 条后滚动
const listMaxStyle = computed(() => {
  if (resized.value) return undefined;
  const rows = Math.min(Math.max(videoNodes.value.length, 10), 20);
  return { maxHeight: `${rows * 24 + 8}px` };
});

function toggle(id: string) {
  cancelChoice();
  const next = new Set(checkedSet.value);
  next.has(id) ? next.delete(id) : next.add(id);
  checkedSet.value = next;
}
function toggleAll() {
  cancelChoice();
  const readyIds = new Set(readyList.value.map(v => v.id));
  const next = new Set(checkedSet.value);
  if (allReadyChecked.value) {
    for (const id of readyIds) next.delete(id);
  } else {
    for (const id of readyIds) next.add(id);
  }
  checkedSet.value = next;
}

/* ---------------- 合并执行 ---------------- */

type Phase = "idle" | "probing" | "choose" | "merging" | "done" | "error";
const phase = ref<Phase>("idle");
const progress = ref(0);
const statusMsg = ref("");
const abortRef = shallowRef<AbortController>();
const busy = computed(() => Boolean(abortRef.value));

/* ---------------- 参数不一致时的选择弹窗 ---------------- */

interface Option { id: string; label: string; note?: string; disabled?: boolean }
interface Section { groups: { label: string; count: number }[]; timeBase?: number; options: Option[] }
interface Decision { video: string; audio: string }
const RAW = "raw";
const choice = shallowRef<{ ids: string[]; urls: string[]; video: Section; audio: Section }>();
const picked = ref<{ video?: string; audio?: string }>({});
const dialog = ref<HTMLDialogElement>();
const ready = computed(() => Boolean(choice.value)
  && (!choice.value?.video.options.length || Boolean(picked.value.video))
  && (!choice.value?.audio.options.length || Boolean(picked.value.audio)));

function setStatus(message: string, next: Phase) {
  statusMsg.value = message;
  phase.value = next;
}

function formatDur(seconds: number | null) {
  return seconds == null ? "" : `${seconds.toFixed(1)}s`;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function cancelChoice() {
  dialog.value?.close();
  if (!choice.value) return;
  choice.value = undefined;
  picked.value = {};
  setStatus("", "idle");
}

function confirmChoice() {
  const current = choice.value;
  if (!current || !ready.value) return;
  dialog.value?.close();
  choice.value = undefined;
  void runMerge(current.ids, { decision: { video: picked.value.video ?? RAW, audio: picked.value.audio ?? RAW }, expectedUrls: current.urls });
}

/** 列出差异和每个选项的后果；不预选，不替人决定 */
function buildChoice(parts: { item: VideoItem; profile: Profile }[], urls: string[]) {
  const profiles = parts.map(part => part.profile);
  const videos = videoGroups(profiles);
  const audios = audioGroups(profiles);
  const timeBase = timeBases(profiles).length > 1 ? parts.length : 0;
  const silent = parts.filter(part => !part.profile.audio).length;
  const codecDiffers = new Set(profiles.map(profile => profile.video.codec_name)).size > 1;
  const resolutionDiffers = new Set(profiles.map(profile => `${profile.video.width}x${profile.video.height}`)).size > 1;
  const fpsDiffers = new Set(profiles.map(profile => profile.video.r_frame_rate)).size > 1;
  const headerNote = resolutionDiffers ? "各段保持各自分辨率；文件头只记录第一段的参数，部分播放器或剪辑软件可能显示异常" : "";
  const video: Section = { groups: videos.map(group => ({ label: group.label, count: group.count })), timeBase, options: [] };
  if (videos.length > 1 || timeBase) {
    video.options.push({ id: RAW, label: "原样拼接，画面完全不动", disabled: codecDiffers,
      note: codecDiffers ? "编码不同，无法原样放在同一条轨道"
        : [headerNote, fpsDiffers ? "各段按各自帧率播放，成片为可变帧率" : "", timeBase ? "时间基不同，播放速度会出错" : ""].filter(Boolean).join("；") });
    if (timeBase && !codecDiffers) video.options.push({ id: "remux", label: "画面数据不动，只无损对齐时间基", note: ["视频不重编码，一个字节不变", headerNote].filter(Boolean).join("；") });
    for (const [index, group] of videos.entries()) {
      if (videos.length < 2) break;
      video.options.push({ id: `v${index}`, label: `统一为 ${group.label}`,
        note: `这 ${group.count} 段原样，其余 ${parts.length - group.count} 段转码到这一档（重编码）` });
    }
  }
  const audio: Section = { groups: [
    ...audios.map(group => ({ label: group.label, count: group.count })),
    ...(silent ? [{ label: "无音轨", count: silent }] : []),
  ], options: [] };
  if (audios.length > 1 || (silent && audios.length)) {
    audio.options.push({ id: RAW, label: "原样拼接，音频完全不动", note: [
      audios.length > 1 ? "参数不同的段声音速度会出错、可能音画不同步" : "",
      silent ? "第一段若无音轨，后面各段的声音会丢失" : "",
    ].filter(Boolean).join("；") });
    for (const [index, group] of audios.entries()) {
      audio.options.push({ id: `a${index}`, label: `统一为 ${group.label}`,
        note: `这 ${group.count} 段音频原样，其余 ${parts.filter(part => part.profile.audio && audioGroups([part.profile])[0]?.key !== group.key).length} 段只重编码音频（画面不动）${silent ? `；无音轨的 ${silent} 段补静音` : ""}` });
    }
  }
  choice.value = { ids: parts.map(part => part.item.id), urls, video, audio };
  picked.value = {};
}

/** 弹窗里的选项编号对应到处理目标：raw 什么都不动；remux 只无损对齐时间基；v 序号统一到那一档 */
function targetsFor(parts: { profile: Profile }[], decision: Decision) {
  const profiles = parts.map(part => part.profile);
  const videos = videoGroups(profiles);
  const audios = audioGroups(profiles);
  const index = (id: string) => Number(id.replace(/\D/g, ""));
  const videoGroup = decision.video.startsWith("v") ? videos[index(decision.video)] : undefined;
  const audioGroup = decision.audio.startsWith("a") ? audios[index(decision.audio)] : undefined;
  if (decision.video.startsWith("v") && !videoGroup || decision.audio.startsWith("a") && !audioGroup) {
    throw new Error("选择后源素材已变化，请重新预检");
  }
  return { video: decision.video === RAW ? undefined : videoTarget(parts[0].profile, videoGroup), audio: audioGroup?.value };
}

async function probe(ffmpeg: BrowserFfmpegFactory, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const data = await new Promise<Parameters<typeof inspectMedia>[0]>((resolve, reject) => {
    ffmpeg.ffprobe(path, (error, result) => error ? reject(error) : resolve(result));
  });
  signal.throwIfAborted();
  return inspectMedia(data);
}

/** 按计划处理一段：画面一致时视频流 copy，只改时间基、音频或补静音 */
function processPart(ffmpeg: BrowserFfmpegFactory, source: string, options: string[], silencePath: string | undefined, target: string) {
  let command = ffmpeg(source);
  if (silencePath) command = command.input(silencePath);
  return new Promise<void>((resolve, reject) => {
    command.outputOptions(options).on("error", reject).on("end", () => resolve()).save(target);
  });
}

async function runMerge(nodeIds: string[], options: { decision?: Decision; expectedUrls?: string[]; signal?: AbortSignal } = {}) {
  if (busy.value) return { error: "正在执行中" };
  cancelChoice();
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  abortRef.value = controller;
  progress.value = 0;
  let workspace: ReturnType<typeof files.getWorkspaceFiles> | undefined;
  let stage: string | undefined;
  try {
    signal.throwIfAborted();
    if (nodeIds.length < 2 || new Set(nodeIds).size !== nodeIds.length) throw new Error("请选择至少 2 个不同的已生成视频节点");
    const byId = new Map(videoNodes.value.map(item => [item.id, item]));
    const picked = nodeIds.map((id, i) => {
      const item = byId.get(id);
      if (!item?.url) throw new Error(`节点 ${item?.label ?? id} 没有可用的视频`);
      if (options.expectedUrls && item.url !== options.expectedUrls[i]) throw new Error("选择后源素材已变化，请重新预检");
      return { ...item, path: workspacePath(item.url) };
    });

    const name = canvasFileName(getPersistence?.()?.canvasPath ?? "");
    setStatus("预检编码参数…", "probing");
    workspace = files.getWorkspaceFiles();
    const ffmpeg = await loadFfmpeg(signal);
    const metadata = new Map<string, Profile>();
    const parts: { item: VideoItem & { path: string }; profile: Profile; path: string }[] = [];
    for (const item of picked) {
      let profile: Profile;
      try {
        profile = metadata.get(item.path) ?? await probe(ffmpeg, item.path, signal);
      } catch (error) {
        throw new Error(`${item.label}：${errorText(error)}`);
      }
      metadata.set(item.path, profile);
      parts.push({ item, profile, path: item.path });
      progress.value = Math.round(parts.length / picked.length * 100);
    }
    durations.value = new Map(parts.map(({ item, profile }) => [item.url!, profile.duration]));

    // 片段完全一致就直接拼；有任何不同就弹窗让人选，不替人决定
    const urls = picked.map(item => item.url!);
    buildChoice(parts, urls);
    const pending = choice.value!;
    const needsChoice = pending.video.options.length || pending.audio.options.length;
    if (needsChoice && !options.decision) {
      dialog.value?.showModal();
      setStatus("片段参数不一致，请在弹窗中选择处理方式", "choose");
      const describe = (section: Section) => section.options.map(({ id, label, note, disabled }) => ({ id, label, note, disabled }));
      return { error: "片段参数不一致，需要选择处理方式", choices: {
        video: { groups: pending.video.groups, timeBase: pending.video.timeBase, options: describe(pending.video) },
        audio: { groups: pending.audio.groups, options: describe(pending.audio) },
      } };
    }
    choice.value = undefined;
    const decision: Decision = options.decision ?? { video: RAW, audio: RAW };
    const { video, audio } = targetsFor(parts, decision);
    // 先定好每段的处理方式，参数不支持的在这一步就报出来，不会处理到一半才停
    const steps = parts.map(part => {
      const plan = planSegment(part.profile, video, audio);
      try {
        return { part, plan, options: unchanged(plan) ? [] : alignmentOptions(part.profile, plan, { video, audio }) };
      } catch (error) {
        throw new Error(`${part.item.label}：${errorText(error)}`);
      }
    });
    const work = steps.filter(step => step.options.length);

    const root = "合并导出视频";
    const input = `${root}/input/${name}`;
    for (const dir of [root, `${root}/input`, input]) {
      signal.throwIfAborted();
      await workspace.mkdir(dir).catch(error => {
        if (!isNameCollision(error)) throw error;
      });
    }
    signal.throwIfAborted();
    const stageDir = `${input}/.merge-${crypto.randomUUID()}`;
    await workspace.mkdir(stageDir);
    stage = stageDir;

    // 需要补静音的段共用一个静音文件，长度取其中最长的一段
    const silence = steps.filter(step => step.plan.audio === "silence");
    const silencePath = silence.length ? `${stage}/silence.wav` : undefined;
    if (silencePath) {
      signal.throwIfAborted();
      await workspace.write(silencePath, new Blob([silenceWav(Math.max(...silence.map(step => step.part.profile.duration)))], { type: "audio/wav" }));
    }

    for (const [index, step] of work.entries()) {
      signal.throwIfAborted();
      const { part, plan } = step;
      setStatus(`处理 ${index + 1}/${work.length}：${stepLabel(plan)}${plan.video === "transcode" ? "" : "（视频不动）"} · ${part.item.label}`, "merging");
      const target = `${stage}/part-${index + 1}.mp4`;
      await processPart(ffmpeg, part.path, step.options, plan.audio === "silence" ? silencePath : undefined, target);
      const aligned = await probe(ffmpeg, target, signal);
      if (!processedOk(part.profile, aligned, plan, video, audio)) throw new Error(`${part.item.label} 处理后未达到选定目标，未生成成片`);
      part.path = target;
      progress.value = Math.round((index + 1) / work.length * 40);
    }

    const playlist = `${stage}/concat.txt`;
    const partial = `${stage}/output.mp4`;
    const total = parts.reduce((sum, part) => sum + part.profile.duration, 0);
    const progressStart = work.length ? 40 : 0;
    signal.throwIfAborted();
    await workspace.write(playlist, concatList(parts.map(part => part.path), 4), true);
    signal.throwIfAborted();
    setStatus("合并中…（流拷贝）", "merging");
    progress.value = progressStart;
    await new Promise<void>((resolve, reject) => {
      ffmpeg(playlist).inputOptions(["-f concat", "-safe 0", "-protocol_whitelist file"])
        .outputOptions(["-map 0:v:0", "-map 0:a:0?", "-c copy"])
        .on("progress", info => {
          const seconds = info.timemark.split(":").reduce((value, part) => value * 60 + Number(part), 0);
          if (Number.isFinite(seconds)) progress.value = Math.max(progress.value,
            Math.min(99, Math.round(progressStart + (100 - progressStart) * seconds / total)));
        })
        .on("error", reject).on("end", () => resolve()).save(partial);
    });

    const result = await probe(ffmpeg, partial, signal);
    const durationTolerance = Math.max(0.2, parts.length * 0.08);
    // 选了原样就只核验时长；选了处理才核验是否达到选定目标
    if (Math.abs(result.duration - total) > durationTolerance || decision.video !== RAW && !processedOk(parts[0].profile, result, steps[0].plan, video, audio)) {
      throw new Error("合并结果的轨道、尺寸或时长异常，未发布成片");
    }
    signal.throwIfAborted();
    const output = await publishExport(workspace, { root, input, name, partial }, concatList(picked.map(item => item.path), 3), signal);
    outputs.value.video = { dataType: "VIDEO", value: { url: output, mimeType: "video/mp4" } };
    const resolutions = resolutionSummary(parts.map(part => part.profile));
    setStatus(`完成：${output} · ${formatDur(result.duration)}（${summarize(steps.map(step => step.plan))}）${resolutions ? `\n成片含多种分辨率，各段保持原样：${resolutions}` : ""}`, "done");
    progress.value = 100;
    return {
      output, total: result.duration, decision,
      segments: steps.map(({ part, plan }) => ({ nodeId: part.item.id, duration: part.profile.duration, resolution: `${part.profile.video.width}x${part.profile.video.height}`, video: plan.video, audio: plan.audio })),
    };
  } catch (error) {
    const message = signal.aborted ? "已停止" : errorText(error);
    setStatus(signal.aborted ? message : `合并失败：${message}`, "error");
    return { error: message };
  } finally {
    if (stage) await workspace?.remove(stage, true).catch(() => {});
    abortRef.value = undefined;
  }
}

function stopRun() {
  if (!abortRef.value || abortRef.value.signal.aborted) return;
  statusMsg.value = "正在停止…";
  abortRef.value.abort(new Error("已停止"));
}

onScopeDispose(stopRun);
nodeEvent.on("save", reason => {
  if (reason === "reload" && busy.value) throw new Error("导出正在进行，请先停止或等待完成");
});
nodeEvent.on("delete", () => {
  if (busy.value) throw new Error("导出正在进行，请先停止或等待完成");
});

/* ---------------- 预览 ---------------- */

const previewUrl = files.useFileUrl(computed(() => outputs.value.video?.value), () => {});

/* ---------------- MCP / Agent 函数 ---------------- */

nodeTools.register({
  name: "listVideoNodes",
  description: "列出画布上有视频输出的节点（含已生成素材路径与时长），按名称排序。未生成的也会列出并标注",
  parameters: z.strictObject({}),
  execute() {
    return {
      total: videoNodes.value.length,
      ready: readyList.value.length,
      nodes: videoNodes.value.map(v => ({
        nodeId: v.id, label: v.label, hasOutput: Boolean(v.url), path: v.url ?? null, duration: v.duration,
      })),
    };
  },
});

nodeTools.register({
  name: "mergeExport",
  description: "把视频节点当前输出的素材原样拼接导出到「合并导出视频」目录，成片文件名 = 画布名 + 日期时间，每次导出为新文件不覆盖旧片。各段参数完全一致时直接流拷贝，不改动任何数据。片段参数有任何不同（分辨率、编码、帧率、音频参数、有声无声）时，插件不会自行决定怎么处理：返回 choices（画面和音频各自的分组、差异和可选项，每项都写明后果），同时在界面弹出选择窗口。必须由人类查看后做出选择，再把选项 id 传入 video / audio 重新调用；其中 id 为 \"raw\" 表示原样拼接。nodeIds 按传入顺序合并；不传则取当前勾选的节点，按名称序合并",
  parameters: z.strictObject({
    nodeIds: z.array(z.string().min(1)).min(2).optional().describe("参与合并的视频节点 ID，按数组顺序合并"),
    video: z.string().optional().describe("人类为画面选定的选项 id（来自上次返回的 choices.video.options），\"raw\" 表示原样拼接"),
    audio: z.string().optional().describe("人类为音频选定的选项 id（来自上次返回的 choices.audio.options），\"raw\" 表示原样拼接"),
  }),
  async execute({ nodeIds, video, audio }, { signal }) {
    const ids = nodeIds ?? checkedIds.value;
    if (!video && !audio) return runMerge(ids, { signal });
    return runMerge(ids, { decision: { video: video || RAW, audio: audio || RAW }, signal });
  },
});
</script>

<style scoped>
:global(.nodeSkeleton.shanmao-merge-export:not(.documentNode)) { width: 220px; }
.mergeExport { display: flex; flex-direction: column; gap: 6px; font-size: 12px; height: 100%; min-height: 0; box-sizing: border-box; }
.headRow { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--el-text-color-secondary); flex: none; }
.headMain b { font-size: 13px; color: var(--el-text-color-primary); }
.hintLine { font-size: 11px; color: #c0392b; font-weight: 600; flex: none; text-align: left; }
.opt { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }
.opt input { width: 13px; height: 13px; margin: 0; cursor: pointer; }
.list { display: flex; flex-direction: column; gap: 1px; overflow-y: auto; padding: 3px 0; border-top: 1px solid var(--el-border-color-lighter); border-bottom: 1px solid var(--el-border-color-lighter); min-height: 0; }
.mergeExport.resized .list { flex: 1 1 auto; }
.empty { padding: 12px 0; text-align: center; font-size: 12px; color: var(--el-text-color-placeholder); }
.row { display: flex; align-items: center; gap: 5px; padding: 2px 3px; border-radius: 3px; font-size: 12px; line-height: 1.5; }
.row:hover { background: var(--el-fill-color-lighter); }
.row.off { opacity: 0.55; }
.ck { flex: none; width: 13px; height: 13px; margin: 0; cursor: pointer; }
.idx { width: 18px; flex: none; text-align: right; font-size: 11px; color: var(--el-text-color-placeholder); }
.nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-regular); }
.st { flex: none; font-size: 11px; color: var(--el-text-color-placeholder); max-width: 88px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.st.ok { color: var(--el-text-color-secondary); }
.bar { height: 3px; flex: none; border-radius: 2px; background: var(--el-fill-color-dark); overflow: hidden; }
.bar i { display: block; height: 100%; border-radius: 2px; background: var(--el-color-primary, #409eff); transition: width 0.25s ease; }
.footRow { display: flex; gap: 6px; flex: none; }
.runBtn { flex: 1; height: 26px; border: 0; border-radius: 5px; background: var(--el-color-primary, #409eff); color: #fff; font-size: 12px; cursor: pointer; }
.runBtn:disabled { opacity: 0.5; cursor: not-allowed; }
.stopBtn { width: 54px; height: 26px; border: 1px solid var(--el-border-color); border-radius: 5px; background: var(--el-bg-color); color: var(--el-text-color-regular); font-size: 12px; cursor: pointer; }
.stopBtn:hover { color: #c0392b; border-color: #c0392b; }
.status { font-size: 11px; line-height: 1.5; color: var(--el-text-color-secondary); word-break: break-all; white-space: pre-wrap; flex: none; }
.status.err { color: #c0392b; }
.preview { width: 100%; max-height: 140px; border-radius: 4px; background: #000; flex: none; }

/* 参数不一致时的选择弹窗：列出差异与后果，不预选 */
.meDialog { width: min(460px, 86vw); padding: 0; border: 1px solid var(--el-border-color, #dcdfe6); border-radius: 10px; background: var(--el-bg-color, #fff); color: var(--el-text-color-primary, #252525); font-size: 12px; }
.meDialog::backdrop { background: #0006; }
.meBody { padding: 16px; }
.meTitle { display: block; color: var(--el-color-warning, #ad7317); font-size: 13px; }
.meLead { margin: 6px 0 10px; color: var(--el-text-color-secondary, #777); }
.meSection { margin-top: 10px; }
.meSection h4 { margin: 0 0 4px; font-size: 12px; }
.meFacts { margin: 0 0 6px; padding: 6px 10px; list-style: none; border-block: 1px solid var(--el-border-color-lighter, #eee); color: var(--el-text-color-regular, #555); }
.meFacts li { padding: 2px 0; }
.meOption { display: flex; align-items: flex-start; gap: 6px; padding: 6px 8px; border: 1px solid var(--el-border-color-lighter, #eee); border-radius: 6px; cursor: pointer; }
.meOption + .meOption { margin-top: 4px; }
.meOption:hover { border-color: var(--el-color-primary); }
.meOption.picked { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9, #ecf5ff); }
.meOption.off { opacity: 0.5; cursor: not-allowed; }
.meOption input { flex: none; margin: 2px 0 0; cursor: pointer; }
.meOption.off input { cursor: not-allowed; }
.meOption small { display: block; margin-top: 2px; color: var(--el-text-color-secondary, #777); font-size: 11px; line-height: 1.4; }
.meActions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.meActions button { min-height: 28px; padding: 2px 12px; border-radius: 5px; font: inherit; cursor: pointer; }
.meCancel { border: 1px solid var(--el-border-color, #dcdfe6); background: var(--el-bg-color, #fff); color: inherit; }
.meGo { border: 0; background: var(--el-color-primary, #409eff); color: #fff; }
.meGo:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
