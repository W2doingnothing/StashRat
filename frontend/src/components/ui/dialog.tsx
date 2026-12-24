import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ComponentProps, ReactNode, Ref } from "react";
export function Modal({
  open,
  onClose,
  title,
  children,
  drawer = false,
  contentRef,
  container,
  onEscapeKeyDown,
  onCloseAutoFocus,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  drawer?: boolean;
  container?: HTMLElement | null;
  contentRef?: Ref<HTMLDivElement>;
  onCloseAutoFocus?: ComponentProps<typeof Dialog.Content>["onCloseAutoFocus"];
  onEscapeKeyDown?: ComponentProps<typeof Dialog.Content>["onEscapeKeyDown"];
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <Dialog.Portal container={container}>
        <Dialog.Overlay
          className={drawer ? "drawer-backdrop" : "modal-backdrop"}
        />
        <Dialog.Content
          ref={contentRef}
          onEscapeKeyDown={onEscapeKeyDown}
          onCloseAutoFocus={onCloseAutoFocus}
          className={drawer ? "drawer" : "modal"}
          aria-describedby={undefined}
        >
          <header className="dialog-header">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close className="icon-btn" aria-label="关闭弹窗">
              <X size={18} />
            </Dialog.Close>
          </header>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
