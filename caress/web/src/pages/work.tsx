import { lazy, Suspense, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Film,
  UserRound,
} from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { Empty } from "@/components/ui/empty";
import { Status } from "@/components/status";
import { ArtworkImage, ImageViewer, type ViewerImage } from "@/components/image-viewer";
import { Select } from "@/components/form-controls";
import { api } from "@/lib/api";
import { actions, sourceLabels } from "@/lib/labels";
import {
  sources,
  type Action,
  type Source,
  type Work as WorkRecord,
  type WorkNeighbor,
} from "@/lib/types";
const CropEditor = lazy(() => import("@/components/crop-editor"));

type WorkLoadState =
  | { kind: "loading" }
  | { kind: "error"; error: string }
  | { kind: "ready"; work: WorkRecord; refreshError: string };

type WorkLoadEvent =
  | { type: "FETCH_START" }
  | { type: "FETCH_SUCCEEDED"; work: WorkRecord }
  | { type: "FETCH_FAILED"; error: string };

function workLoadReducer(
  state: WorkLoadState,
  event: WorkLoadEvent,
): WorkLoadState {
  switch (event.type) {
    case "FETCH_START":
      if (state.kind === "ready")
        return { ...state, refreshError: "" };
      return { kind: "loading" };
    case "FETCH_SUCCEEDED":
      return { kind: "ready", work: event.work, refreshError: "" };
    case "FETCH_FAILED":
      if (state.kind === "ready")
        return { ...state, refreshError: event.error };
      return { kind: "error", error: event.error };
  }
}

export default function Work({
  id,
  order,
  open,
  revision,
  submitting,
  writing,
  start,
  run,
  refresh,
  emby,
}: {
  id: string;
  order: WorkNeighbor[];
  open: (neighbor: WorkNeighbor) => void;
  revision: number;
  submitting: boolean;
  writing: boolean;
  start: (ids: string[], action: Action, source?: Source) => Promise<boolean>;
  run: (fn: () => Promise<unknown>) => void;
  refresh: () => void;
  emby: string;
}) {
  const [load, dispatchLoad] = useReducer(workLoadReducer, { kind: "loading" });
  const [action, setAction] = useState<Action>("scrape"),
    [source, setSource] = useState<Source | "">(""),
    [crop, setCrop] = useState(false),
    [viewer, setViewer] = useState<{ images: ViewerImage[]; index: number } | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    dispatchLoad({ type: "FETCH_START" });
    void api<WorkRecord>(`works/${id}`, "GET", undefined, abort.signal)
      .then((value) => {
        if (!abort.signal.aborted)
          dispatchLoad({ type: "FETCH_SUCCEEDED", work: value });
      })
      .catch((e: Error) => {
        if (!abort.signal.aborted)
          dispatchLoad({ type: "FETCH_FAILED", error: e.message });
      });
    return () => abort.abort();
  }, [id, revision]);
  const work = load.kind === "ready" ? load.work : null;
  const title = useRef<HTMLHeadingElement>(null);
  const loaded = load.kind !== "loading";
  useLayoutEffect(() => {
    if (!loaded) return;
    title.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [loaded]);
  const [coverSaved, setCoverSaved] = useState(false);
  const position = order.findIndex((row) => row.id === id);
  const previous = position > 0 ? order[position - 1] : null,
    next = position >= 0 ? order[position + 1] || null : null;
  const images = work
    ? [
        ...(work.poster ? [{ src: work.poster, title: "封面" }] : []),
        ...work.backdrops.map((src, index) => ({
          src,
          title: `图片 ${index + 1}`,
        })),
      ]
    : [];
  const empty = <span className="text-muted-foreground">—</span>;
  const avatarPlaceholder = (
    <UserRound className="size-8" strokeWidth={1.5} aria-hidden="true" />
  );
  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div
          aria-label="作品切换"
          className="flex flex-wrap items-center gap-2"
        >
          <ButtonLink variant="ghost" href="#library" className="mr-auto">
            返回
          </ButtonLink>
          <Button
            variant="ghost"
            disabled={!previous}
            title={previous?.label}
            onClick={() => {
              if (previous) open(previous);
            }}
          >
            <ArrowLeft className="size-4" />
            上一部
          </Button>
          <Button
            variant="ghost"
            disabled={!next}
            title={next?.label}
            onClick={() => {
              if (next) open(next);
            }}
          >
            下一部
            <ArrowRight className="size-4" />
          </Button>
        </div>
      </div>
      {load.kind === "error" ? (
        <div className="space-y-3">
          <h1 ref={title} tabIndex={-1} className="text-2xl font-semibold">无法读取作品</h1>
          <Alert role="alert">
            <p>{load.error}</p>
            <Button variant="outline" onClick={refresh}>
              重新加载
            </Button>
          </Alert>
        </div>
      ) : load.kind === "loading" || !work ? (
        <Empty><p role="status">正在读取作品…</p></Empty>
      ) : (
        <>
          {load.refreshError && (
            <Alert role="alert">
              <p>{load.refreshError}</p>
              <Button variant="outline" onClick={refresh}>
                重新加载
              </Button>
            </Alert>
          )}
          <div className="work-overview grid gap-x-6 gap-y-4">
            <div className="work-identity space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm text-muted-foreground">
                  {work.code || "无法识别番号"}
                </span>
                <Status status={writing ? "running" : work.status} />
              </div>
              <h1 ref={title} tabIndex={-1} className="wrap-anywhere text-2xl font-semibold">
                {work.title}
              </h1>
              <p className="wrap-anywhere text-sm text-muted-foreground">
                原始标题：{work.original_title || empty}
              </p>
              {!writing && !load.refreshError && work.error && (
                <Alert role="alert">{work.error}</Alert>
              )}
            </div>
            <div className="work-actions space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {work.status !== "unsupported" && (
                  <Select
                    label="处理方式"
                    value={action}
                    onChange={(value) => setAction(value as Action)}
                    options={actions}
                  />
                )}
                {work.status !== "unsupported" && (
                  <Select
                    label="数据来源"
                    value={source}
                    onChange={(value) => setSource(value as Source | "")}
                    options={{
                      "": "自动选择来源",
                      ...Object.fromEntries(sources.map((s) => [s, sourceLabels[s]])),
                    }}
                  />
                )}
                {work.status !== "unsupported" && (
                  <Button
                    disabled={submitting}
                    onClick={() =>
                      run(() => start([id], action, source || undefined))
                    }
                  >
                    开始处理
                  </Button>
                )}
              </div>
              <a
                className="inline-flex items-center gap-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                href={emby + work.emby_url}
                target="_blank"
                rel="noreferrer"
              >
                在 Emby 中打开
                <ExternalLink className="size-3.5" />
              </a>
              <p role="status" className={coverSaved ? "text-sm text-muted-foreground" : "sr-only"}>
                {coverSaved ? "封面已保存" : ""}
              </p>
            </div>
            <div className="work-poster w-full max-w-40 sm:max-w-none">
              {work.poster ? (
                <button
                  type="button"
                  aria-label="查看封面"
                  className="block w-full max-w-40 rounded-lg sm:max-w-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setViewer({ images, index: 0 })}
                >
                  <ArtworkImage
                    key={work.poster}
                    src={work.poster}
                    alt="封面"
                    className="aspect-[2/3] w-full rounded-lg bg-muted object-contain"
                  />
                </button>
              ) : (
                <div className="flex aspect-[2/3] w-full items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <Film className="size-10" aria-label="暂无封面" />
                </div>
              )}
              <Button
                className="mt-3"
                variant="outline"
                disabled={writing || work.status === "unsupported"}
                onClick={() => { setCoverSaved(false); setCrop(true); }}
              >
                裁剪封面
              </Button>
            </div>
            <div className="work-metadata">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm [&>dd]:wrap-anywhere">
                <dt className="text-muted-foreground">发行日期</dt>
                <dd>{work.release_date?.slice(0, 10) || work.year || empty}</dd>
                <dt className="text-muted-foreground">制作商</dt>
                <dd>{work.studios.join("、") || empty}</dd>
                <dt className="text-muted-foreground">类型</dt>
                <dd>{work.genres.join("、") || empty}</dd>
                <dt className="text-muted-foreground">标签</dt>
                <dd>{work.tags.join("、") || empty}</dd>
              </dl>
            </div>
          </div>
          <section>
            <h2 className="mb-3 font-medium">简介</h2>
            <p className="max-w-[44em] whitespace-pre-wrap text-sm leading-6">
              {work.plot || empty}
            </p>
          </section>
          <section>
            <h2 className="mb-3 font-medium">人物</h2>
            {work.people.length ? (
              <div className="flex flex-wrap gap-4">
                {work.people.map((person, index) => (
                  <div
                    key={`${person.id || person.name}-${index}`}
                    className="w-20 text-sm"
                  >
                    <div className="mb-2 flex aspect-[2/3] w-full items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground">
                      {person.image ? (
                        <ArtworkImage
                          key={person.image}
                          src={person.image}
                          alt={person.name}
                          loading="lazy"
                          className="size-full object-cover"
                          fallback={avatarPlaceholder}
                        />
                      ) : (
                        <span role="img" aria-label="暂无头像">
                          {avatarPlaceholder}
                        </span>
                      )}
                    </div>
                    <p className="wrap-anywhere">{person.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {person.type === "Actor"
                        ? "演员"
                        : person.type === "Director"
                          ? "导演"
                          : person.type}
                    </p>
                  </div>
                ))}
              </div>
            ) : (
              empty
            )}
          </section>
          {!!work.backdrops.length && (
            <section>
              <h2 className="mb-3 font-medium">图片</h2>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {work.backdrops.map((url, index) => (
                  <button
                    key={url}
                    type="button"
                    aria-label={`查看图片 ${index + 1}`}
                    className="overflow-hidden rounded-md bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setViewer({ images, index: index + (work.poster ? 1 : 0) })}
                  >
                    <ArtworkImage
                      src={url}
                      alt={`图片 ${index + 1}`}
                      className="aspect-video w-full object-contain"
                      loading="lazy"
                    />
                  </button>
                ))}
              </div>
            </section>
          )}
          {work.related_errors?.map((message, index) => (
            <Alert key={index}>{message}</Alert>
          ))}
          <ul
            aria-label="媒体文件"
            className="space-y-3 border-t pt-4 text-sm text-muted-foreground"
          >
            {[work, ...(work.related || [])].map((row) => (
              <li key={row.id} className="space-y-2">
                {row.media.map((media) => (
                  <div key={media.path} className="space-y-1">
                    <p className="break-all">{media.path}</p>
                    <p className="text-xs">
                      {[
                        media.subtitles ? "字幕" : "",
                        media.uncensored ? "无码破解" : "",
                        media.ai_uncensored ? "AI 破解" : "",
                        media.part ? `第 ${media.part} 集` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                ))}
                {row.id !== work.id && row.error && (
                  <p className="text-destructive">{row.error}</p>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {viewer && (
        <ImageViewer
          images={viewer.images}
          initialIndex={viewer.index}
          close={() => setViewer(null)}
        />
      )}
      {crop && (
        <Suspense fallback={<Empty><p role="status">正在加载…</p></Empty>}>
          <CropEditor
            id={id}
            busy={writing}
            close={() => setCrop(false)}
            applied={() => {
              setCrop(false);
              setCoverSaved(true);
              refresh();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
