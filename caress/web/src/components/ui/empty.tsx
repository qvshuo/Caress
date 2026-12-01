import type { ReactNode } from "react";

export function Empty({ children = "暂无内容" }: { children?: ReactNode }) {
  return (
    <div className="grid justify-items-center gap-3 px-4 py-10 text-center text-sm text-muted-foreground">{children}</div>
  );
}
