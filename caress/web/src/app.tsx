import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { Library as LibraryIcon, Settings2 } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { Empty } from "@/components/ui/empty";
import {
  ConfirmationDialog,
  type Confirmation,
} from "@/components/confirmation-dialog";
import { Library } from "@/pages/library";
import { BatchProgress } from "@/components/batch-progress";
import { api } from "@/lib/api";
import type {
  Action,
  Batch,
  Settings as Preferences,
  Source,
  WorkNeighbor,
} from "@/lib/types";
import { useListState } from "@/hooks/use-list-state";
import type { LibraryPreferences } from "@/lib/types";
import { version } from "../package.json";
const Settings = lazy(() => import("@/pages/settings"));
const Work = lazy(() => import("@/pages/work"));

type Route =
  | { kind: "library" }
  | { kind: "work"; id: string }
  | { kind: "settings" };

function parseRoute(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw.startsWith("settings")) return { kind: "settings" };
  if (raw.startsWith("library/work/")) {
    const id = raw.split("/")[2];
    if (id) return { kind: "work", id };
  }
  return { kind: "library" };
}

type BootState =
  | { kind: "loading" }
  | { kind: "failed"; error: string }
  | { kind: "ready"; settings: Preferences };

interface BatchCoordinatorState {
  batch: Batch | null;
  phase: "idle" | "submitting" | "stopping";
  pollFailures: number;
  offline: boolean;
}

type BatchCoordinatorEvent =
  | { type: "SYNCED"; batch: Batch | null }
  | { type: "POLL_FAILED" }
  | { type: "SUBMIT_START" }
  | { type: "STOP_START" }
  | { type: "OPERATION_DONE"; batch?: Batch };

function batchReducer(
  state: BatchCoordinatorState,
  event: BatchCoordinatorEvent,
): BatchCoordinatorState {
  switch (event.type) {
    case "SYNCED":
      return {
        ...state,
        batch: event.batch,
        pollFailures: 0,
        offline: false,
      };
    case "POLL_FAILED": {
      const pollFailures = state.pollFailures + 1;
      return {
        ...state,
        pollFailures,
        offline: pollFailures >= 3 || state.offline,
      };
    }
    case "SUBMIT_START":
      return { ...state, phase: "submitting" };
    case "STOP_START":
      return { ...state, phase: "stopping" };
    case "OPERATION_DONE":
      return event.batch === undefined
        ? { ...state, phase: "idle" }
        : { phase: "idle", batch: event.batch, pollFailures: 0, offline: false };
  }
}

export function App() {
  const [list, setList] = useListState<LibraryPreferences>("works", () => ({
    query: "",
    filter: "",
    version: "",
    page: 1,
    pageSize: 100,
  }));
  const [order, setOrder] = useState<WorkNeighbor[]>([]);
  const returnTo = useRef<{ id: string; top: number | null } | null>(null);
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  const [boot, setBoot] = useState<BootState>({ kind: "loading" });
  const [batchState, dispatchBatch] = useReducer(batchReducer, {
    batch: null,
    phase: "idle",
    pollFailures: 0,
    offline: false,
  });
  const batchMutation = useRef(false);
  const batchRef = useRef<Batch | null>(null);
  const batchGeneration = useRef(0);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const confirmationRef = useRef<Confirmation | null>(null);
  const run = useCallback((fn: () => Promise<unknown>) => {
    void fn().catch((e: unknown) =>
      setNotice(e instanceof Error ? e.message : "操作失败"),
    );
  }, []);
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  const batchRequest = useRef<{
    generation: number;
    promise: Promise<boolean>;
  } | null>(null);
  const syncBatch = useCallback(() => {
    const current = batchRequest.current;
    if (current && current.generation === batchGeneration.current)
      return current.promise;
    const generation = ++batchGeneration.current;
    const request = api<Batch | null>("batch").then((value) => {
      if (generation !== batchGeneration.current) return false;
      const previous = batchRef.current;
      batchRef.current = value;
      dispatchBatch({ type: "SYNCED", batch: value });
      const activeRoute = parseRoute(location.hash);
      const detail = activeRoute.kind === "work" ? activeRoute.id : undefined;
      const result = (b: Batch | null) =>
        b?.items.findLast((item) => item.id === detail && item.status !== "pending")?.status;
      const changed =
        value?.id !== previous?.id || value?.status !== previous?.status ||
        (!!detail && result(value) !== result(previous) &&
          !["pending", "running"].includes(result(value) || ""));
      if (changed) refresh();
      return changed;
    }).finally(() => {
      if (batchRequest.current?.promise === request) batchRequest.current = null;
    });
    batchRequest.current = { generation, promise: request };
    return request;
  }, [refresh]);
  useEffect(() => {
    const sync = () => {
      if (!document.hidden) run(syncBatch);
    };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [run, syncBatch]);
  const navigate = useCallback((next: string) => {
    location.hash = next;
    setRoute(parseRoute(next));
  }, []);
  useEffect(() => {
    const hash = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", hash);
    void api<Preferences>("settings")
      .then(async (value) => {
        setBoot({ kind: "ready", settings: value });
        try {
          await syncBatch();
        } catch (e: unknown) {
          setNotice(e instanceof Error ? e.message : "操作失败");
        }
        if (!value.configured) navigate("settings");
      })
      .catch((e: unknown) => {
        setBoot({
          kind: "failed",
          error: e instanceof Error ? e.message : "操作失败",
        });
      });
    return () => window.removeEventListener("hashchange", hash);
  }, [navigate, syncBatch]);
  const batch = batchState.batch;
  const busy = batch?.status === "running";
  const stopping =
    batchState.phase === "stopping" || Boolean(busy && batch?.cancelling);
  const startDisabled = batchState.phase !== "idle" || stopping;
  useEffect(() => {
    if (!busy) return;
    let active = true,
      pending = false;
    const timer = setInterval(() => {
      if (
        pending || document.hidden ||
        batchRequest.current?.generation === batchGeneration.current
      ) return;
      pending = true;
      const request = syncBatch();
      const generation = batchGeneration.current;
      void request
        .catch(() => {
          if (active && generation === batchGeneration.current)
            dispatchBatch({ type: "POLL_FAILED" });
        })
        .finally(() => {
          pending = false;
        });
    }, 1500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [busy, syncBatch]);
  const start = async (ids: string[], action: Action, source?: Source) => {
    if (startDisabled || batchMutation.current) return false;
    batchMutation.current = true;
    dispatchBatch({ type: "SUBMIT_START" });
    try {
      if (action === "force") {
        const accepted = await new Promise<boolean>((resolve) => {
          const value = { resolve, count: ids.length };
          confirmationRef.current = value;
          setConfirmation(value);
        });
        if (!accepted) {
          dispatchBatch({ type: "OPERATION_DONE" });
          return false;
        }
      }
      batchGeneration.current++;
      const result = await api<Batch>("batch", "POST", {
        ids,
        action,
        source: source || null,
        confirmed: action === "force",
      });
      batchGeneration.current++;
      batchRef.current = result;
      dispatchBatch({ type: "OPERATION_DONE", batch: result });
      if (result.status !== "running") refresh();
      return true;
    } catch (error) {
      dispatchBatch({ type: "OPERATION_DONE" });
      throw error;
    } finally {
      batchMutation.current = false;
    }
  };
  const progress =
    batch ? (
      <BatchProgress
        batch={batch}
        order={order}
        stopping={stopping}
        submitting={batchState.phase === "submitting"}
        offline={Boolean(busy && batchState.offline)}
        cancel={() =>
          run(async () => {
            if (batchMutation.current) return;
            batchMutation.current = true;
            dispatchBatch({ type: "STOP_START" });
            try {
              batchGeneration.current++;
              const result = await api<Batch>("batch/cancel", "POST");
              batchGeneration.current++;
              batchRef.current = result;
              dispatchBatch({ type: "OPERATION_DONE", batch: result });
              refresh();
            } catch (error) {
              dispatchBatch({ type: "OPERATION_DONE" });
              throw error;
            } finally {
              batchMutation.current = false;
            }
          })
        }
      />
    ) : null;
  const tab = route.kind === "settings" ? "settings" : "library";
  const ident = route.kind === "work" ? route.id : undefined;
  const settings = boot.kind === "ready" ? boot.settings : null;
  const lastRoute = useRef(route.kind);
  useLayoutEffect(() => {
    const previous = lastRoute.current;
    lastRoute.current = route.kind;
    if (previous === route.kind || route.kind === "work") return;
    if (route.kind === "library" && returnTo.current && settings?.configured) return;
    document.getElementById("page-title")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [route.kind, settings?.configured]);
  return (
    <main className="mx-auto max-w-6xl px-4 py-6 sm:px-8">
      <header className="mb-6 flex min-h-9 items-center justify-between gap-4">
        {ident ? (
          <span className="text-sm font-medium text-muted-foreground">作品详情</span>
        ) : (
          <h1 id="page-title" tabIndex={-1} className="text-2xl font-semibold">
            {tab === "settings" ? "设置" : "作品"}
          </h1>
        )}
        <nav
          aria-label="主导航"
          className="ml-auto inline-flex shrink-0 gap-1 rounded-lg bg-muted p-1"
        >
          <ButtonLink
            variant="navigation"
            size="navigation"
            aria-current={tab === "library" ? "page" : undefined}
            href="#library"
          >
            <LibraryIcon className="size-4" />
            作品
          </ButtonLink>
          <ButtonLink
            variant="navigation"
            size="navigation"
            aria-current={tab === "settings" ? "page" : undefined}
            href="#settings"
          >
            <Settings2 className="size-4" />
            设置
          </ButtonLink>
        </nav>
      </header>
      {boot.kind === "failed" ? (
        <>
          <Alert role="alert" className="mb-4 flex items-start justify-between gap-3">
            <span>{boot.error}</span>
          </Alert>
          <Empty>
            <Button variant="outline" onClick={() => location.reload()}>
              重试
            </Button>
          </Empty>
        </>
      ) : (
        <>
          {notice && (
            <Alert
              role="alert"
              className="mb-4 flex items-start justify-between gap-3"
            >
              <span>{notice}</span>
              {settings && (
                <Button size="sm" variant="ghost" onClick={() => setNotice("")}>
                  关闭
                </Button>
              )}
            </Alert>
          )}
          {!settings ? (
            <Empty><p role="status">正在加载…</p></Empty>
          ) : (
            <Suspense fallback={<Empty><p role="status">正在加载…</p></Empty>}>
              {tab === "library" && settings.configured && progress && <div className="mb-4">{progress}</div>}
              {tab === "settings" ? (
                <Settings
                  initial={settings}
                  saved={(value) => {
                    setBoot({ kind: "ready", settings: value });
                    refresh();
                  }}
                  busy={!!busy}
                />
              ) : ident ? (
                <Work
                  key={ident}
                  id={ident}
                  order={order}
                  open={(neighbor) => {
                    returnTo.current = { id: neighbor.id, top: null };
                    setList((s) => ({
                      ...s,
                      page: Math.floor(neighbor.position / s.pageSize) + 1,
                    }));
                    navigate(`library/work/${neighbor.id}`);
                  }}
                  revision={revision}
                  submitting={startDisabled}
                  writing={batch?.current.includes(ident) ?? false}
                  start={start}
                  run={run}
                  refresh={refresh}
                  emby={settings.emby.url}
                />
              ) : (
                <Library
                  state={list}
                  setOrder={setOrder}
                  setState={setList}
                  revision={revision}
                  configured={settings.configured}
                  batchLimit={settings.batch_limit}
                  batch={batch}
                  start={start}
                  run={run}
                  returnTo={returnTo}
                  open={(id) => {
                    returnTo.current = { id, top: window.scrollY };
                    navigate(`library/work/${id}`);
                  }}
                  refresh={() => run(async () => {
                    let refreshed = false;
                    try {
                      refreshed = await syncBatch();
                    } finally {
                      if (!refreshed) refresh();
                    }
                  })}
                  submitting={startDisabled}
                />
              )}
            </Suspense>
          )}
        </>
      )}
      <footer className="mt-12 border-t pt-4 text-xs text-muted-foreground">
        Caress {version}
      </footer>
      <ConfirmationDialog
        value={confirmation}
        close={(answer) => {
          confirmationRef.current?.resolve(answer);
          confirmationRef.current = null;
          setConfirmation(null);
        }}
      />
    </main>
  );
}
