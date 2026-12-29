import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pilotOptions } from './service-db.mjs';

// 從受測工作樹的套件清單解析，使用與 DailyTask 相同的資料庫驅動和執行檔。
const require = createRequire(resolve('tests/db/harness.ts'));
const url = pathToFileURL(require.resolve('embedded-postgres'));
const { default: EmbeddedPostgres } = await import(url.href);

/** 限定於已驗證的 DailyTask 拋棄式叢集，透過套件公開的建構參數調整初始化。 */
export default class PilotPostgres extends EmbeddedPostgres {
  /** 既有啟動、連線、停止與目錄清除均由原套件和測試框架管理。 */
  constructor(options) {
    super(pilotOptions(options));
  }
}
