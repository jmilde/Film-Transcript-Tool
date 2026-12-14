import { Fragment } from 'react'
import { Dialog, DialogContent } from '../../components/ui/Dialog'
import { Kbd } from '../../components/ui/Kbd'
import { useShortcutsDialogStore } from '../../store/shortcutsDialog'
import { SHORTCUT_GROUPS } from './shortcuts'

/**
 * Lists the keyboard shortcuts that apply on the current page; opened from
 * the header's keyboard button or with `?`. Playback/transcript groups only
 * show in the video workspace, where those keys are live.
 */
export function ShortcutsDialog({ inVideoWorkspace }: { inVideoWorkspace: boolean }) {
  const isOpen = useShortcutsDialogStore((s) => s.isOpen)
  const setOpen = useShortcutsDialogStore((s) => s.setOpen)
  const groups = SHORTCUT_GROUPS.filter((g) => g.scope === 'global' || inVideoWorkspace)
  return (
    <Dialog open={isOpen} onOpenChange={setOpen}>
      <DialogContent title="Keyboard shortcuts" className="max-w-lg">
        <div className="space-y-4">
          {groups.map((group) => (
            <section key={group.title}>
              <h3 className="mb-1.5 text-small font-semibold text-text-muted">{group.title}</h3>
              <ul className="space-y-1">
                {group.shortcuts.map((shortcut) => (
                  <li
                    key={shortcut.description}
                    className="flex items-center justify-between gap-4 text-body text-text"
                  >
                    <span>{shortcut.description}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {shortcut.combos.map((combo, i) => (
                        <Fragment key={combo.join('+')}>
                          {i > 0 && <span className="text-small text-text-muted">/</span>}
                          {combo.map((key) => (
                            <Kbd key={key}>{key}</Kbd>
                          ))}
                        </Fragment>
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
