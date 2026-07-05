/// <reference types="vite/client" />

// Vite 環境變數宣告
interface ImportMetaEnv {
  readonly VITE_MAPBOX_TOKEN: string;
  readonly VITE_COMMUTER_API_BASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

// CSS module 宣告（讓 `import "mapbox-gl/dist/mapbox-gl.css"` typecheck 過）
declare module "*.css";
