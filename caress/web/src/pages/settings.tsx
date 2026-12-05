import { useEffect, useReducer, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { SecretInput } from "@/components/secret-input";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, StickyActions } from "@/components/form-controls";
import { api } from "@/lib/api";
import {
  sources,
  type Settings as Preferences,
  type Source,
} from "@/lib/types";
const categories: Record<string, string> = {
  censored: "有码",
  uncensored: "无码",
  fc2: "FC2",
  unknown: "未知",
};
interface LibraryOption {
  id: string;
  name: string;
}
type EmbyConnectionState =
  | { kind: "idle"; libraries: null }
  | { kind: "connecting"; libraries: LibraryOption[] | null }
  | { kind: "connected"; libraries: LibraryOption[]; message: string }
  | { kind: "error"; libraries: LibraryOption[] | null; error: string };
type AsyncFeedback =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "success"; text: string }
  | { kind: "error"; text: string };
interface SettingsOpsState {
  emby: EmbyConnectionState;
  translation: AsyncFeedback;
  save: AsyncFeedback;
}
type SettingsOpsEvent =
  | { type: "EMBY_INVALIDATE" }
  | { type: "EMBY_START" }
  | { type: "EMBY_SUCCEEDED"; libraries: LibraryOption[]; message: string }
  | { type: "EMBY_FAILED"; error: string }
  | { type: "TRANSLATION_INVALIDATE" }
  | { type: "TRANSLATION_START" }
  | { type: "TRANSLATION_SUCCEEDED"; text: string }
  | { type: "TRANSLATION_FAILED"; error: string }
  | { type: "CLEAR_SAVE" }
  | { type: "SAVE_START" }
  | { type: "SAVE_SUCCEEDED"; text: string }
  | { type: "SAVE_FAILED"; error: string };

function settingsOpsReducer(
  state: SettingsOpsState,
  event: SettingsOpsEvent,
): SettingsOpsState {
  switch (event.type) {
    case "EMBY_INVALIDATE":
      return {
        ...state,
        emby: { kind: "idle", libraries: null },
        save: state.save.kind === "pending" ? state.save : { kind: "idle" },
      };
    case "EMBY_START":
      return {
        ...state,
        emby: {
          kind: "connecting",
          libraries: state.emby.libraries,
        },
      };
    case "EMBY_SUCCEEDED":
      return {
        ...state,
        emby: {
          kind: "connected",
          libraries: event.libraries,
          message: event.message,
        },
      };
    case "EMBY_FAILED":
      return {
        ...state,
        emby: {
          kind: "error",
          libraries: state.emby.libraries,
          error: event.error,
        },
      };
    case "TRANSLATION_INVALIDATE":
      return {
        ...state,
        translation: { kind: "idle" },
        save: state.save.kind === "pending" ? state.save : { kind: "idle" },
      };
    case "TRANSLATION_START":
      return { ...state, translation: { kind: "pending" } };
    case "TRANSLATION_SUCCEEDED":
      return {
        ...state,
        translation: { kind: "success", text: event.text },
      };
    case "TRANSLATION_FAILED":
      return {
        ...state,
        translation: { kind: "error", text: event.error },
      };
    case "CLEAR_SAVE":
      if (state.save.kind === "pending" || state.save.kind === "idle")
        return state;
      return { ...state, save: { kind: "idle" } };
    case "SAVE_START":
      return { ...state, save: { kind: "pending" } };
    case "SAVE_SUCCEEDED":
      return { ...state, save: { kind: "success", text: event.text } };
    case "SAVE_FAILED":
      return { ...state, save: { kind: "error", text: event.error } };
  }
}

function sameAddress(first: string, second: string) {
  return first.replace(/\/+$/, "") === second.replace(/\/+$/, "");
}

function feedbackMessage(text: string, error: boolean) {
  return text ? (
    <p
      role={error ? "alert" : "status"}
      className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}
    >
      {text}
    </p>
  ) : null;
}

export default function Settings({
  initial,
  saved,
  busy,
}: {
  initial: Preferences;
  saved: (value: Preferences) => void;
  busy: boolean;
}) {
  const [value, setValue] = useState(() => structuredClone(initial));
  const [routes, setRoutes] = useState(() =>
    Object.fromEntries(
      Object.entries(initial.routes).map(([key, route]) => [
        key,
        route.join(","),
      ]),
    ),
  );
  const [ops, dispatch] = useReducer(settingsOpsReducer, {
    emby: { kind: "idle", libraries: null },
    translation: { kind: "idle" },
    save: { kind: "idle" },
  });
  const [routeError, setRouteError] = useState<{ category: string; text: string } | null>(null);
  const embyOp = useRef<AbortController | null>(null);
  const translationOp = useRef<AbortController | null>(null);
  const saveOp = useRef<AbortController | null>(null);
  useEffect(() => {
    if (initial.configured) void connect(initial);
    return () => {
      embyOp.current?.abort();
      translationOp.current?.abort();
      saveOp.current?.abort();
    };
  }, []);
  function invalidateConnection() {
    embyOp.current?.abort();
    dispatch({ type: "EMBY_INVALIDATE" });
  }
  function credentials(settings: Preferences) {
    return {
      ...settings,
      emby: {
        ...settings.emby,
        api_key: settings.emby.api_key ?? (sameAddress(settings.emby.url, initial.emby.url) ? undefined : ""),
      },
      translation: {
        ...settings.translation,
        api_key: settings.translation.api_key ?? (
          sameAddress(settings.translation.endpoint, initial.translation.endpoint) ? undefined : ""
        ),
      },
    };
  }
  function connect(settings: Preferences) {
    embyOp.current?.abort();
    const controller = new AbortController();
    embyOp.current = controller;
    dispatch({ type: "EMBY_START" });
    return api<LibraryOption[]>(
      "settings/libraries",
      "POST",
      { emby: credentials(settings).emby },
      controller.signal,
    )
      .then((rows) => {
        if (controller.signal.aborted) return;
        dispatch({
          type: "EMBY_SUCCEEDED",
          libraries: rows,
          message: rows.length ? "" : "没有可用媒体库",
        });
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        dispatch({
          type: "EMBY_FAILED",
          error: e instanceof Error ? e.message : "操作失败",
        });
      });
  }
  function testTranslation() {
    translationOp.current?.abort();
    const controller = new AbortController();
    translationOp.current = controller;
    dispatch({ type: "TRANSLATION_START" });
    void api<{ valid: boolean; sample: string; error: string }>(
      "settings/test/translation",
      "POST",
      { translation: credentials(value).translation },
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result.valid) {
          dispatch({
            type: "TRANSLATION_FAILED",
            error: result.error || "操作失败",
          });
          return;
        }
        dispatch({ type: "TRANSLATION_SUCCEEDED", text: "测试通过" });
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        dispatch({
          type: "TRANSLATION_FAILED",
          error: e instanceof Error ? e.message : "操作失败",
        });
      });
  }
  function currentSettings() {
    const next: Record<string, Source[]> = {};
    for (const [category, text] of Object.entries(routes)) {
      const list = text.split(",").map((s) => s.trim().toLowerCase());
      if (
        !list.length ||
        list.some((s) => !sources.includes(s as Source)) ||
        new Set(list).size !== list.length
      )
        return { error: { category, text: `${categories[category]}来源无效` } };
      if (category === "censored" && list.includes("avsox"))
        return { error: { category, text: "AVSOX 不支持有码作品" } };
      next[category] = list as Source[];
    }
    return { payload: { ...credentials(value), routes: next } };
  }
  const saving = ops.save.kind === "pending";
  const connectingEmby = ops.emby.kind === "connecting";
  const testingTranslation = ops.translation.kind === "pending";
  const libraries = ops.emby.libraries;
  const embyMessage =
    ops.emby.kind === "error"
      ? feedbackMessage(ops.emby.error, true)
      : ops.emby.kind === "connected"
        ? feedbackMessage(ops.emby.message, false)
        : null;
  const translationMessage =
    ops.translation.kind === "success" || ops.translation.kind === "error"
      ? feedbackMessage(ops.translation.text, ops.translation.kind === "error")
      : null;
  const saveMessage =
    !routeError && (ops.save.kind === "success" || ops.save.kind === "error")
      ? feedbackMessage(ops.save.text, ops.save.kind === "error")
      : null;
  return (
    <form
      className="max-w-3xl space-y-8"
      onSubmit={(e) => {
        e.preventDefault();
        const result = currentSettings();
        if (result.error) {
          setRouteError(result.error);
          e.currentTarget.querySelector<HTMLInputElement>(`#source-${result.error.category}`)?.focus();
          return;
        }
        setRouteError(null);
        saveOp.current?.abort();
        const controller = new AbortController();
        saveOp.current = controller;
        dispatch({ type: "SAVE_START" });
        void api<Preferences>("settings", "PUT", result.payload, controller.signal)
          .then((next) => {
            if (controller.signal.aborted) return;
            setValue(next);
            setRoutes(
              Object.fromEntries(
                Object.entries(next.routes).map(([key, route]) => [
                  key,
                  route.join(","),
                ]),
              ),
            );
            saved(next);
            dispatch({ type: "SAVE_SUCCEEDED", text: "已保存" });
          })
          .catch((error: unknown) => {
            if (controller.signal.aborted) return;
            dispatch({
              type: "SAVE_FAILED",
              error: error instanceof Error ? error.message : "操作失败",
            });
          });
      }}
    >
      <fieldset className="space-y-4" disabled={saving || busy}>
        <legend className="mb-3 text-lg font-semibold">Emby</legend>
        {busy ? (
          <p role="status" className="text-sm text-muted-foreground">批次结束后可修改 Emby 设置。</p>
        ) : !value.configured && (
          <p className="text-sm text-muted-foreground">连接 Emby，选择媒体库后保存。</p>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="服务器地址">
            <Input
              type="url"
              required
              placeholder="http://emby:8096"
              value={value.emby.url}
              onChange={(e) => {
                invalidateConnection();
                setValue((v) => ({
                  ...v,
                  emby: { ...v.emby, url: e.target.value, library_ids: [] },
                }));
              }}
            />
          </Field>
          <Field label="API Key">
            <SecretInput
              configured={value.emby.has_api_key && sameAddress(value.emby.url, initial.emby.url)}
              value={value.emby.api_key}
              onChange={(api_key) => {
                invalidateConnection();
                setValue((v) => ({ ...v, emby: { ...v.emby, api_key } }));
              }}
            />
          </Field>
        </div>
        <Button
          type="button"
          variant="outline"
          disabled={connectingEmby || saving || busy}
          aria-busy={connectingEmby}
          onClick={() => void connect(value)}
        >
          {connectingEmby && <LoaderCircle className="size-4 animate-spin" />}
          连接
        </Button>
        {embyMessage}
        <div className="space-y-3">
          {!!libraries?.length && <p className="text-sm">媒体库</p>}
          {libraries ? (
            <div className="flex flex-wrap gap-x-6 gap-y-3">
              {libraries.map((lib) => (
                <label
                  key={lib.id}
                  className="inline-flex items-center gap-2 text-sm"
                >
                  <Checkbox
                    checked={value.emby.library_ids.includes(lib.id)}
                    onCheckedChange={(checked) => {
                      dispatch({ type: "CLEAR_SAVE" });
                      setValue((v) => ({
                        ...v,
                        emby: {
                          ...v.emby,
                          library_ids: checked
                            ? [...v.emby.library_ids, lib.id]
                            : v.emby.library_ids.filter((id) => id !== lib.id),
                        },
                      }));
                    }}
                  />
                  {lib.name}
                </label>
              ))}
            </div>
          ) : null}
        </div>
      </fieldset>
      <fieldset className="space-y-4 border-t" disabled={saving}>
        <legend className="pr-3 text-lg font-semibold">翻译</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="API 地址" wide>
            <Input
              type="url"
              value={value.translation.endpoint}
              onChange={(e) => {
                translationOp.current?.abort();
                dispatch({ type: "TRANSLATION_INVALIDATE" });
                setValue((v) => ({
                  ...v,
                  translation: { ...v.translation, endpoint: e.target.value },
                }));
              }}
            />
          </Field>
          <Field label="模型">
            <Input
              value={value.translation.model}
              onChange={(e) => {
                translationOp.current?.abort();
                dispatch({ type: "TRANSLATION_INVALIDATE" });
                setValue((v) => ({
                  ...v,
                  translation: { ...v.translation, model: e.target.value },
                }));
              }}
            />
          </Field>
          <Field label="API Key">
            <SecretInput
              configured={value.translation.has_api_key && sameAddress(value.translation.endpoint, initial.translation.endpoint)}
              value={value.translation.api_key}
              onChange={(api_key) => {
                translationOp.current?.abort();
                dispatch({ type: "TRANSLATION_INVALIDATE" });
                setValue((v) => ({
                  ...v,
                  translation: { ...v.translation, api_key },
                }));
              }}
            />
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            disabled={testingTranslation || saving}
            aria-busy={testingTranslation}
            onClick={testTranslation}
          >
            {testingTranslation && (
              <LoaderCircle className="size-4 animate-spin" />
            )}
            测试
          </Button>
        </div>
        {translationMessage}
      </fieldset>
      <fieldset className="space-y-4 border-t" disabled={saving}>
        <legend className="pr-3 text-lg font-semibold">来源优先级</legend>
        <p className="text-sm text-muted-foreground">按查询顺序填写来源，使用逗号分隔。</p>
        {Object.entries(categories).map(([key, label]) => (
          <div key={key} className="space-y-1">
            <Field label={label}>
              <Input
                id={`source-${key}`}
                aria-invalid={routeError?.category === key || undefined}
                aria-describedby={routeError?.category === key ? "source-error" : undefined}
                value={routes[key] ?? ""}
                className="font-mono text-sm"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => {
                  dispatch({ type: "CLEAR_SAVE" });
                  if (routeError?.category === key) setRouteError(null);
                  setRoutes((old) => ({ ...old, [key]: e.target.value }));
                }}
              />
            </Field>
            {routeError?.category === key && (
              <p id="source-error" role="alert" className="text-sm text-destructive">{routeError.text}</p>
            )}
          </div>
        ))}
      </fieldset>
      <StickyActions>
        {saveMessage}
        <Button type="submit" disabled={saving} aria-busy={saving}>
          {saving && <LoaderCircle className="size-4 animate-spin" />}
          保存
        </Button>
      </StickyActions>
    </form>
  );
}
