import type { ChangeEvent } from "react";

export function pickLocalFiles(
  event: ChangeEvent<HTMLInputElement>,
  onFiles: (files: FileList) => void,
): void {
  const files = event.currentTarget.files;
  if (files && files.length > 0) onFiles(files);
  event.currentTarget.value = "";
}
