import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import ReactCrop, { type PercentCrop } from "react-image-crop";
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, LoaderCircle, Minus, Plus,
  RotateCcw,
  ScanFace,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { cropBox, percentCrop } from "@/lib/crop";
import type { Crop } from "@/lib/types";

type CropState =
  | { kind: "loading_initial" }
  | { kind: "load_failed"; error: string }
  | {
      kind: "ready";
      crop: Crop;
      selection: PercentCrop;
      previewError: string;
      noticeError: string;
    }
  | {
      kind: "reloading_source";
      crop: Crop;
      selection: PercentCrop;
      previewError: string;
    }
  | {
      kind: "dragging";
      crop: Crop;
      selection: PercentCrop;
      previewError: string;
    }
  | {
      kind: "previewing";
      crop: Crop;
      selection: PercentCrop;
    }
  | {
      kind: "saving";
      crop: Crop;
      selection: PercentCrop;
    };

type CropEvent =
  | { type: "SOURCE_START" }
  | { type: "SOURCE_LOADED"; crop: Crop }
  | { type: "SOURCE_FAILED"; error: string }
  | { type: "DRAG_CHANGE"; selection: PercentCrop }
  | { type: "DRAG_ABORT" }
  | { type: "PREVIEW_START" }
  | { type: "PREVIEW_SUCCEEDED"; crop: Crop }
  | { type: "PREVIEW_FAILED"; error: string }
  | { type: "IMAGE_LOAD_FAILED"; error: string }
  | { type: "SAVE_START" }
  | { type: "SAVE_FAILED"; error: string };

function cropReducer(state: CropState, event: CropEvent): CropState {
  switch (event.type) {
    case "SOURCE_START":
      if (state.kind === "loading_initial" || state.kind === "load_failed")
        return { kind: "loading_initial" };
      return {
        kind: "reloading_source",
        crop: state.crop,
        selection: state.selection,
        previewError: state.kind === "previewing" || state.kind === "saving" ? "" : state.previewError,
      };
    case "SOURCE_LOADED":
      return {
        kind: "ready",
        crop: event.crop,
        selection: percentCrop(event.crop.box, event.crop.width, event.crop.height),
        previewError: "",
        noticeError: "",
      };
    case "SOURCE_FAILED":
      if (state.kind === "reloading_source")
        return {
          kind: "ready",
          crop: state.crop,
          selection: state.selection,
          previewError: state.previewError,
          noticeError: event.error,
        };
      return { kind: "load_failed", error: event.error };
    case "DRAG_CHANGE":
      if (state.kind === "loading_initial" || state.kind === "load_failed") return state;
      return {
        kind: "dragging",
        crop: state.crop,
        selection: event.selection,
        previewError: state.kind === "previewing" || state.kind === "saving" ? "" : state.previewError,
      };
    case "DRAG_ABORT":
      if (state.kind !== "dragging") return state;
      return {
        kind: "ready",
        crop: state.crop,
        selection: percentCrop(state.crop.box, state.crop.width, state.crop.height),
        previewError: state.previewError,
        noticeError: "",
      };
    case "PREVIEW_START":
      if (state.kind === "loading_initial" || state.kind === "load_failed") return state;
      return {
        kind: "previewing",
        crop: state.crop,
        selection: state.selection,
      };
    case "PREVIEW_SUCCEEDED":
      if (state.kind === "loading_initial" || state.kind === "load_failed") return state;
      return {
        kind: "ready",
        crop: event.crop,
        selection: percentCrop(event.crop.box, event.crop.width, event.crop.height),
        previewError: "",
        noticeError: "",
      };
    case "PREVIEW_FAILED":
      if (state.kind === "loading_initial" || state.kind === "load_failed") return state;
      return {
        kind: "ready",
        crop: state.crop,
        selection: state.selection,
        previewError: event.error,
        noticeError: "",
      };
    case "IMAGE_LOAD_FAILED":
      if (state.kind === "loading_initial" || state.kind === "load_failed") return state;
      return {
        kind: "ready",
        crop: state.crop,
        selection: state.selection,
        previewError: event.error,
        noticeError: "",
      };
    case "SAVE_START":
      if (state.kind !== "ready") return state;
      return {
        kind: "saving",
        crop: state.crop,
        selection: state.selection,
      };
    case "SAVE_FAILED":
      if (state.kind !== "saving") return state;
      return {
        kind: "ready",
        crop: state.crop,
        selection: state.selection,
        previewError: "",
        noticeError: event.error,
      };
  }
}

export default function CropEditor({
  id,
  busy,
  close,
  applied,
}: {
  id: string;
  busy: boolean;
  close: () => void;
  applied: () => void;
}) {
  const [state, dispatch] = useReducer(cropReducer, { kind: "loading_initial" });
  const session = useRef(""),
    version = useRef(0);
  const base = `works/${id}/crop`;
  const active = useRef(true);
  const crop = "crop" in state ? state.crop : null;
  const selection = "selection" in state ? state.selection : undefined;
  const acquire = useCallback(
    async (fromSource = false) => {
      const ticket = ++version.current;
      dispatch({ type: "SOURCE_START" });
      try {
        const value = await api<Crop>(
          `${base}/source${fromSource ? "?fetch_source=true" : ""}`,
          "POST",
        );
        if (!active.current || ticket !== version.current) {
          if (value.token !== session.current)
            void api(`${base}/${value.token}`, "DELETE").catch(() => {});
          return;
        }
        const old = session.current;
        session.current = value.token;
        dispatch({ type: "SOURCE_LOADED", crop: value });
        if (old && old !== value.token)
          void api(`${base}/${old}`, "DELETE").catch(() => {});
      } catch (e) {
        if (active.current && ticket === version.current)
          dispatch({
            type: "SOURCE_FAILED",
            error: e instanceof Error ? e.message : "无法获取原封面",
          });
      }
    },
    [base],
  );
  useEffect(() => {
    active.current = true;
    void acquire();
    return () => {
      active.current = false;
      version.current++;
      if (session.current)
        void api(`${base}/${session.current}`, "DELETE").catch(() => {});
    };
  }, [acquire, base]);
  useEffect(() => {
    if (state.kind !== "dragging") return;
    if (busy) {
      dispatch({ type: "DRAG_ABORT" });
      return;
    }
    let frame = 0;
    const settle = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => dispatch({ type: "DRAG_ABORT" }));
    };
    window.addEventListener("pointerup", settle);
    window.addEventListener("pointercancel", settle);
    window.addEventListener("blur", settle);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointerup", settle);
      window.removeEventListener("pointercancel", settle);
      window.removeEventListener("blur", settle);
    };
  }, [state.kind, busy]);
  async function preview(box?: Crop["box"], center = false) {
    if (!crop) return;
    const ticket = ++version.current;
    dispatch({ type: "PREVIEW_START" });
    try {
      const value = await api<Crop>(`${base}/preview`, "POST", {
        token: crop.token,
        box,
        center,
      });
      if (!active.current || ticket !== version.current) return;
      dispatch({
        type: "PREVIEW_SUCCEEDED",
        crop: { ...value, token: crop.token },
      });
    } catch (e) {
      if (active.current && ticket === version.current)
        dispatch({
          type: "PREVIEW_FAILED",
          error: e instanceof Error ? e.message : "裁剪失败",
        });
    }
  }
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 }),
    [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry)
        setBounds({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frame]);
  const scale =
    dimensions.width && dimensions.height
      ? Math.min(
          1,
          bounds.width / dimensions.width,
          bounds.height / dimensions.height,
        )
      : 0;
  const saving = state.kind === "saving";
  const loadingInitial = state.kind === "loading_initial";
  const reloadingSource = state.kind === "reloading_source";
  const canReload =
    (state.kind === "load_failed" || state.kind === "ready") && !busy;
  const canAdjust = state.kind === "ready" && !busy;
  const canSave = state.kind === "ready" && !busy && !state.previewError;
  const alertMessage =
    state.kind === "load_failed"
      ? state.error
      : state.kind === "ready"
        ? state.previewError || state.noticeError
        : "";
  function adjust(dx: number, dy: number, zoom: number) {
    if (state.kind !== "ready" || !crop || !canAdjust) return;
    const [x, y, width, height] = cropBox(state.selection, crop.width, crop.height);
    const step = Math.max(1, Math.round(Math.min(crop.width, crop.height) / 50));
    const maxUnit = Math.min(Math.floor(crop.width / 2), Math.floor(crop.height / 3));
    const unit = Math.max(1, Math.min(maxUnit, width / 2 + zoom * step));
    const changed: Crop["box"] = [
      Math.round(x + (width - unit * 2) / 2) + dx * step,
      Math.round(y + (height - unit * 3) / 2) + dy * step,
      unit * 2,
      unit * 3,
    ];
    const next = cropBox(percentCrop(changed, crop.width, crop.height), crop.width, crop.height);
    if (next.every((value, index) => value === crop.box[index]) && !state.previewError) return;
    dispatch({ type: "DRAG_CHANGE", selection: percentCrop(next, crop.width, crop.height) });
    void preview(next);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={!saving}
        className="crop-dialog h-[90dvh] grid-rows-[auto_auto_minmax(7rem,1fr)_auto] overflow-y-auto sm:max-w-4xl"
      >
        <DialogHeader>
          <DialogTitle>裁剪封面</DialogTitle>
        </DialogHeader>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              disabled={!canReload}
              onClick={() => void acquire(true)}
            >
              {reloadingSource ? "正在获取封面…" : "重新获取封面"}
            </Button>
            <Button
              variant="outline"
              disabled={!canAdjust}
              onClick={() => void preview()}
            >
              <ScanFace className="size-4" />
              自动裁剪
            </Button>
            <Button
              variant="outline"
              size="icon"
              aria-label="重置选框"
              title="重置选框"
              disabled={!canAdjust}
              onClick={() => void preview(undefined, true)}
            >
              <RotateCcw />
            </Button>
          </div>
          {crop && (
            <details className="text-sm">
              <summary className="w-fit rounded px-2 py-1.5">精确调整</summary>
              <div role="group" aria-label="移动和缩放选框" className="mt-2 flex flex-wrap gap-2">
                {([
                  ["向左移动", ArrowLeft, -1, 0, 0],
                  ["向上移动", ArrowUp, 0, -1, 0],
                  ["向下移动", ArrowDown, 0, 1, 0],
                  ["向右移动", ArrowRight, 1, 0, 0],
                  ["缩小选框", Minus, 0, 0, -1],
                  ["放大选框", Plus, 0, 0, 1],
                ] as const).map(([label, Icon, dx, dy, zoom]) => (
                  <Button key={label} size="icon" variant="outline" aria-label={label} title={label}
                    aria-disabled={!canAdjust} onClick={() => adjust(dx, dy, zoom)}>
                    <Icon />
                  </Button>
                ))}
              </div>
            </details>
          )}
        </div>
        {crop ? (
          <div className="crop-workspace grid min-h-0 gap-4">
            <div
              ref={setFrame}
              data-slot="crop-stage"
              className="flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-md bg-muted p-2"
            >
              <ReactCrop
                crop={selection}
                aspect={2 / 3}
                keepSelection
                disabled={saving || busy || reloadingSource}
                onChange={(_, p) => {
                  version.current++;
                  dispatch({ type: "DRAG_CHANGE", selection: p });
                }}
                onComplete={(_, p) =>
                  void preview(cropBox(p, crop.width, crop.height))
                }
                ariaLabels={{
                  cropArea: "裁剪选框",
                  nwDragHandle: "左上缩放",
                  nDragHandle: "上侧缩放",
                  neDragHandle: "右上缩放",
                  eDragHandle: "右侧缩放",
                  seDragHandle: "右下缩放",
                  sDragHandle: "下侧缩放",
                  swDragHandle: "左下缩放",
                  wDragHandle: "左侧缩放",
                }}
              >
                <img
                  src={`/api/${base}/${crop.token}/image`}
                  alt="裁剪原图"
                  className="block max-h-full max-w-full object-contain"
                  style={
                    scale > 0
                      ? {
                          width: dimensions.width * scale,
                          height: dimensions.height * scale,
                        }
                      : undefined
                  }
                  onLoad={(event) =>
                    setDimensions({
                      width: event.currentTarget.naturalWidth,
                      height: event.currentTarget.naturalHeight,
                    })
                  }
                  draggable={false}
                  onError={() =>
                    dispatch({ type: "IMAGE_LOAD_FAILED", error: "原图加载失败" })
                  }
                />
              </ReactCrop>
            </div>
            <div className="flex min-h-0 items-center justify-center gap-3 sm:flex-col">
              <img
                src={crop.preview}
                alt="裁剪预览"
                className="max-h-full max-w-28 rounded-md object-contain sm:max-w-full"
              />
              <span className="text-xs text-muted-foreground">2:3</span>
            </div>
          </div>
        ) : (
          <div
            role="status"
            className="flex min-h-0 items-center justify-center gap-2 text-sm text-muted-foreground"
          >
            {loadingInitial && <LoaderCircle className="size-4 animate-spin" />}
            {loadingInitial ? "正在获取封面…" : ""}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-3">
          {busy && <p role="status" className="mr-auto text-sm text-muted-foreground">作品处理完成后可保存封面</p>}
          {alertMessage && (
            <p role="alert" className="mr-auto text-sm text-destructive">
              {alertMessage}
            </p>
          )}
          <Button variant="outline" disabled={saving} onClick={close}>
            取消
          </Button>
          <Button
            aria-busy={saving}
            disabled={!canSave}
            onClick={() => {
              if (!crop) return;
              dispatch({ type: "SAVE_START" });
              void api<{ success: boolean }>(`${base}/apply`, "POST", {
                token: crop.token,
                box: crop.box,
              })
                .then(() => {
                  if (active.current) applied();
                })
                .catch((e: Error) => {
                  if (active.current)
                    dispatch({
                      type: "SAVE_FAILED",
                      error: `封面保存失败：${e.message}`,
                    });
                });
            }}
          >
            {saving && <LoaderCircle className="size-4 animate-spin" />}保存
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
