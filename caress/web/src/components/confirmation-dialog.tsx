import { useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";

export interface Confirmation {
  count: number;
  resolve: (answer: boolean) => void;
}

export function ConfirmationDialog({
  value,
  close,
}: {
  value: Confirmation | null;
  close: (answer: boolean) => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={!!value}
      onOpenChange={(open) => {
        if (!open) close(false);
      }}
    >
      <DialogContent
        initialFocus={cancel}
        showCloseButton={false}
        className="max-h-[85dvh] overflow-y-auto"
      >
        <DialogHeader className="pr-0 text-left">
          <DialogTitle>替换所有的元数据？</DialogTitle>
          <DialogDescription>
            将处理所选 {value?.count ?? 0} 部作品及其关联分集，并写回 Emby。
          </DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm wrap-anywhere">
          <li>来源缺失的元数据字段将被清空。</li>
          <li>有新封面或头像时替换原图。来源没有背景图时清空现有背景图。</li>
          <li>写入失败时，部分更改可能已保存到 Emby。</li>
        </ul>
        <DialogFooter className="flex-row justify-end">
          <Button ref={cancel} variant="outline" onClick={() => close(false)}>
            取消
          </Button>
          <Button variant="destructive" onClick={() => close(true)}>替换</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
