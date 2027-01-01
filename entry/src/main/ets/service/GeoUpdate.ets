import { BusinessError } from '@kit.BasicServicesKit';
import { connection, http } from '@kit.NetworkKit';
import { fileIo, hash } from '@kit.CoreFileKit';
import { I18n } from 'proxy_core';
import { GEO_BASE_URL, GEO_MAX_FILE_BYTES, GEO_MIN_FILE_BYTES, GeoResourceSpec, parseSha256Sum } from './GeoDataFormat';

let updating = false;

async function offline(): Promise<boolean> {
  try {
    return !(await connection.hasDefaultNet());
  } catch (_) {
    return false;
  }
}

async function checksum(asset: string): Promise<string> {
  const client = http.createHttp();
  try {
    const result = await client.request(GEO_BASE_URL + asset + '.sha256sum', {
      usingCache: false, maxRedirects: 5, connectTimeout: 15000, readTimeout: 30000,
      expectDataType: http.HttpDataType.STRING, maxLimit: 4096
    });
    if (result.responseCode !== 200) throw new Error('HTTP ' + result.responseCode);
    const digest = parseSha256Sum(result.result as string, asset);
    if (!digest) throw new Error('verify');
    return digest;
  } finally {
    client.destroy();
  }
}

async function download(asset: string, path: string, progress: (bytes: number) => void): Promise<void> {
  const client = http.createHttp();
  let failure = '';
  let received = 0;
  let reported = 0;
  try {
    const file = fileIo.openSync(path, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
    try {
      client.on('dataReceive', (chunk: ArrayBuffer) => {
        if (failure) return;
        received += chunk.byteLength;
        if (received > GEO_MAX_FILE_BYTES) {
          failure = 'verify';
        } else {
          try {
            if (fileIo.writeSync(file.fd, chunk) !== chunk.byteLength) failure = 'storage';
          } catch (_) {
            failure = 'storage';
          }
        }
        if (failure) {
          client.destroy();
        } else if (received - reported >= 262144) {
          reported = received;
          progress(received);
        }
      });
      const status = await client.requestInStream(GEO_BASE_URL + asset, {
        usingCache: false, maxRedirects: 5, connectTimeout: 15000, readTimeout: 120000
      });
      if (status !== 200) throw new Error('HTTP ' + status);
      if (received < GEO_MIN_FILE_BYTES) throw new Error('verify');
      await fileIo.fsync(file.fd);
    } finally {
      fileIo.closeSync(file);
    }
  } catch (error) {
    if (failure) throw new Error(failure);
    const original = error as BusinessError;
    const wrapped = new Error(original?.message ?? String(error));
    if (original?.code !== undefined) (wrapped as BusinessError).code = original.code;
    throw wrapped;
  } finally {
    if (!failure) client.destroy();
  }
}

// 每次操作只提交一个数据库。rename 前的任何错误都不会修改正在使用的文件。
export async function updateGeo(dir: string, spec: GeoResourceSpec, progress: (bytes: number) => void): Promise<string> {
  if (updating) return I18n.t('geo_busy');
  updating = true;
  const target = dir + '/' + spec.fileName;
  const temp = dir + '/geo/' + spec.fileName + '.download';
  try {
    if (await offline()) return I18n.t('geo_offline');
    const expected = await checksum(spec.assetName);
    if (!(await fileIo.access(dir + '/geo'))) await fileIo.mkdir(dir + '/geo', true);
    await download(spec.assetName, temp, progress);
    progress(-1);
    if ((await hash.hash(temp, 'sha256')).toLowerCase() !== expected) throw new Error('verify');
    await fileIo.rename(temp, target);
    return I18n.t('geo_done');
  } catch (error) {
    const message = (error as Error).message ?? '';
    if (message === 'verify') return I18n.t('geo_invalid');
    if (message.startsWith('HTTP ')) return I18n.t('geo_network') + ' (' + message + ')';
    const code = (error as BusinessError).code;
    if (message === 'storage' || (code >= 13900000 && code < 14000000)) return I18n.t('geo_storage');
    if (await offline()) return I18n.t('geo_offline');
    return I18n.t('geo_network') + (code ? ' (' + code + ')' : '');
  } finally {
    try { await fileIo.unlink(temp); } catch (_) {}
    updating = false;
  }
}
