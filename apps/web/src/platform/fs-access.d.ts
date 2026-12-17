// File System Access API parts not yet in TypeScript's DOM lib (Chromium only).

type FileSystemPermissionMode = "read" | "readwrite";

interface FileSystemHandle {
  queryPermission(desc?: { mode?: FileSystemPermissionMode }): Promise<PermissionState>;
  requestPermission(desc?: { mode?: FileSystemPermissionMode }): Promise<PermissionState>;
}

interface Window {
  showDirectoryPicker(options?: {
    id?: string;
    mode?: FileSystemPermissionMode;
    startIn?: FileSystemHandle | "documents" | "desktop" | "downloads";
  }): Promise<FileSystemDirectoryHandle>;
}
