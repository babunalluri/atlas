import { Button } from "@/components/ui/Button";
import { CloseIcon, TrashIcon } from "@/components/ui/icons";
import { AdminFormDialog } from "@/components/ui/AdminFormDialog";

function deleteUserConfirmMessage(user: {
  displayName: string;
  email: string | null;
}) {
  const email = user.email?.trim();
  const who = email ? `${user.displayName} (${email})` : user.displayName;
  return (
    `Remove ${who} from this workspace? They lose access here, and what was kept only ` +
    "for them here is deleted: personal memory, impressions, connected apps, personal " +
    "secrets, personal schedules and personal API keys. Their activities stay. This " +
    "cannot be undone."
  );
}

export function DeleteUserDialog({
  user,
  busy = false,
  onClose,
  onConfirm,
}: {
  user: { displayName: string; email: string | null };
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <AdminFormDialog
      title="Remove user"
      subtitle={deleteUserConfirmMessage(user)}
      titleId="delete-user-title"
      showCloseButton
      className="max-w-md"
      onClose={busy ? () => undefined : onClose}
    >
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          icon={<CloseIcon />}
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="danger"
          size="sm"
          icon={<TrashIcon />}
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "Removing…" : "Remove"}
        </Button>
      </div>
    </AdminFormDialog>
  );
}
