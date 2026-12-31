export const hasFiles = (data: DataTransfer | null): boolean => !!data && [...data.types].includes('Files')

/** A file that misses the composer would otherwise replace the app. Dragged text still lands in fields. */
export function blockFileDrops(): void {
  const block = (event: DragEvent): void => {
    if (event.defaultPrevented || !hasFiles(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer!.dropEffect = 'none'
  }
  window.addEventListener('dragover', block)
  window.addEventListener('drop', block)
}
