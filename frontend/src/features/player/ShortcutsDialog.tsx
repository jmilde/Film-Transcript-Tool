import { Dialog, DialogContent } from '../../components/ui/Dialog'
import { Kbd } from '../../components/ui/Kbd'
import { SHORTCUT_GROUPS } from './shortcuts'

interface ShortcutsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** Lists every workspace keyboard shortcut; opened with `?` or the player's keyboard button. */
export function ShortcutsDialog({ open, onOpenChange }: ShortcutsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Keyboard shortcuts">
        <div className="space-y-4">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.title}>
              <h3 className="mb-1.5 text-small font-semibold text-text-muted">{group.title}</h3>
              <ul className="space-y-1">
                {group.shortcuts.map((shortcut) => (
                  <li
                    key={shortcut.keys.join('+')}
                    className="flex items-center justify-between gap-4 text-body text-text"
                  >
                    <span>{shortcut.description}</span>
                    <span className="flex shrink-0 gap-1">
                      {shortcut.keys.map((key) => (
                        <Kbd key={key}>{key}</Kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
