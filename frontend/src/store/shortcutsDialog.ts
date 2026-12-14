import { create } from 'zustand'

/** Whether the keyboard-shortcuts dialog (header button or `?`) is open. */
interface ShortcutsDialogState {
  isOpen: boolean
  setOpen: (isOpen: boolean) => void
}

export const useShortcutsDialogStore = create<ShortcutsDialogState>((set) => ({
  isOpen: false,
  setOpen: (isOpen) => set({ isOpen }),
}))
