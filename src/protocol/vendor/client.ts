// @ts-nocheck — 逐字节移植自参考实现（MIT），保持行为一致，不做类型改写
/* BLE 客户端：连接 / precomm / pair / login / auth / 寄存器 / RGB / OTA
 *
 * 逐字节保留 nninebot 网页版（MIT：EVWD1337/NinebotDebug、
 * sunce66666666/Ninebot-BFG-Calibration）的原始行为。
 */

import { concat, hex, randomBytes, readI32LE, readU16LE, sleep, u32le } from './bytes';
import { md5 } from './crypto';
import { Encryption2 } from './encryption2';
import { CMD_IAP_BEGIN, CMD_IAP_CRC, CMD_IAP_RESET, CMD_IAP_WRITE, CMD_WRITE_NR, DIS_BEGIN_TIMEOUT_MS, DIS_BOARD_ID, DIS_CRC_TIMEOUT_MS, DIS_HANDLE_RGB1_INDEX, DIS_HANDLE_RGB2_INDEX, DIS_IAP_LENGTH, DIS_WRITE_TIMEOUT_MS, HANDLE_RGB_GATT_WAIT_MS, HANDLE_RGB_WRITE_INTERVAL_MS, IAP_RESET_SETTLE_MS, PROTOCOL2_BT_ID, TFT_BEGIN_TIMEOUT_MS, TFT_BOARD_ID, TFT_CRC_TIMEOUT_MS, TFT_IAP_LENGTH, TFT_SMALL_PACKET_INTERVAL_MS, TFT_WRITE_TIMEOUT_MS, UUID_RX_NINEBOT, UUID_RX_NORDIC, UUID_SERVICE_NINEBOT, UUID_SERVICE_NORDIC, UUID_TX_NINEBOT, UUID_TX_NORDIC, calculateIapCrc } from './constants';
function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

class NinebotBleClient {
  constructor(listener) {
    this.listener = listener || {};
    this.device = null;
    this.server = null;
    this.tx = null;
    this.rx = null;
    this.encryption = null;
    this.deviceName = "";
    this.counter = 2;
    this.highestReceived = -1;
    this.pending = null;
    this.authenticated = false;
    this.otaInProgress = false;
    this.writeQueue = Promise.resolve();
    this.receiveBuffer = new Uint8Array(0);
    this.notificationQueue = Promise.resolve();
    this.identity = null;
    this.disconnecting = false;
    this.gattListenersAttached = false;
    this.debugCaptureBle = false;
    this.authBoard = 0x04;
    this.authBoardMode = "auto";
    this.gattSummary = null;
    this._freshIdentity = false;
    this._boundDevice = null;
    this._boundRx = null;
    this._onGattDisconnected = () => {
      if (this.disconnecting) return;
      this.handleUnexpectedDisconnect("车辆蓝牙已断开");
    };
    this._onCharacteristicValueChanged = (event) => {
      const value = event.target?.value;
      if (!value) return;
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      this.notificationQueue = this.notificationQueue
        .then(() => this.handleNotification(bytes))
        .catch((error) => this.fail(`处理车辆通知失败：${error.message}`));
    };
  }

  setAuthBoardMode(mode) {
    if (mode === "0x04" || mode === "0x09" || mode === "auto") {
      this.authBoardMode = mode;
    } else {
      this.authBoardMode = "auto";
    }
  }

  getAuthBoardMode() {
    return this.authBoardMode;
  }

  getGattSummary() {
    return this.gattSummary;
  }

  log(message) {
    this.listener.onLog?.(message);
  }

  status(message) {
    this.listener.onStatus?.(message);
  }

  detachGattListeners(stopNotify = false) {
    if (this._boundRx) {
      try {
        this._boundRx.removeEventListener("characteristicvaluechanged", this._onCharacteristicValueChanged);
      } catch {}
      if (stopNotify && typeof this._boundRx.stopNotifications === "function") {
        try {
          const p = this._boundRx.stopNotifications();
          if (p && typeof p.catch === "function") p.catch(() => {});
        } catch {}
      }
      this._boundRx = null;
    }
    if (this._boundDevice) {
      try {
        this._boundDevice.removeEventListener("gattserverdisconnected", this._onGattDisconnected);
      } catch {}
      this._boundDevice = null;
    }
    this.gattListenersAttached = false;
  }

  /* ---------------------------------------------------------------- */
  /* connection                                                       */
  /* ---------------------------------------------------------------- */

  async connect(nameOverride = "", deviceOverride = null, requestOptions = null) {
    if (this.server || this._boundDevice || this._boundRx || this.pending) {
      this.disconnect("准备重新连接");
    }
    this.disconnecting = false;
    this.gattSummary = null;
    this.identity = null;
    this._freshIdentity = false;
    this.authBoard = 0x04;
    this.receiveBuffer = new Uint8Array(0);
    this.notificationQueue = Promise.resolve();
    this.writeQueue = Promise.resolve();

    if (!deviceOverride && !navigator.bluetooth) {
      throw new Error(
        "此浏览器不支持 Web Bluetooth。请使用 Bluefy（iOS）或 Chrome/Edge（桌面/Android）。"
      );
    }
    let device = deviceOverride;
    if (!device) {
      this.status("正在打开蓝牙设备选择器…");
      device = await navigator.bluetooth.requestDevice(
        requestOptions || {
          acceptAllDevices: true,
          optionalServices: [UUID_SERVICE_NORDIC, UUID_SERVICE_NINEBOT],
        }
      );
    } else {
      this.status("使用已发现的设备…");
    }
    this.device = device;
    const override = String(nameOverride || "").trim();
    this.deviceName = override || device.name || "";
    this.log(
      `selected_device_name=${device.name || "(null)"}${override ? ` override=${override}` : ""} id=${device.id}`
    );

    if (!this.deviceName) {
      throw new Error(
        "系统没有返回设备广播名。Encryption2 初始密钥由广播名派生，无法继续。请确认车辆仪表已通电并在 Bluefy 中选择带 SN 名称的设备。"
      );
    }

    if (this.device.gatt?.connected) {
      try {
        this.device.gatt.disconnect();
      } catch {}
      await sleep(150);
    }

    this.detachGattListeners(false);
    this._boundDevice = this.device;
    this.device.addEventListener("gattserverdisconnected", this._onGattDisconnected);

    try {
      this.status("正在建立 GATT 连接…");
      this.server = await this.device.gatt.connect();

      let service = null;
      let txUuid = UUID_TX_NORDIC;
      let rxUuid = UUID_RX_NORDIC;
      try {
        service = await this.server.getPrimaryService(UUID_SERVICE_NORDIC);
        this.log(`匹配 Ninebot service=${UUID_SERVICE_NORDIC}`);
      } catch (error) {
        this.log(`Nordic 服务未找到：${error.message}`);
      }
      if (!service) {
        try {
          service = await this.server.getPrimaryService(UUID_SERVICE_NINEBOT);
          txUuid = UUID_TX_NINEBOT;
          rxUuid = UUID_RX_NINEBOT;
          this.log(`匹配 Ninebot service=${UUID_SERVICE_NINEBOT}`);
        } catch (error) {
          this.log(`Ninebot 服务未找到：${error.message}`);
        }
      }
      if (!service) {
        await this.logGattInventory();
        throw new Error("该设备没有官方 Ninebot GATT 服务；可能选错了 BLE 设备，未发送握手。");
      }

      this.tx = await service.getCharacteristic(txUuid);
      this.rx = await service.getCharacteristic(rxUuid);
      this.gattSummary = {
        deviceName: this.deviceName,
        serviceUuid: service.uuid,
        txUuid,
        rxUuid,
        writeWithResponse: !!this.tx.properties.write,
        writeWithoutResponse: !!this.tx.properties.writeWithoutResponse,
      };
      this.log(
        `tx_properties=0x${(this.tx.properties.write ? 0x04 : 0) |
        (this.tx.properties.writeWithoutResponse ? 0x08 : 0)} write_type=${
        this.tx.properties.writeWithoutResponse ? "no-response" : "with-response"
      }`
      );

      this._boundRx = this.rx;
      this.rx.addEventListener("characteristicvaluechanged", this._onCharacteristicValueChanged);
      this.gattListenersAttached = true;
      await this.rx.startNotifications();
      this.log("通知通道已启用");

      this.encryption = await Encryption2.create(this.deviceName);
      this.counter = 2;
      this.highestReceived = -1;
      this.receiveBuffer = new Uint8Array(0);
      this.authenticated = false;

      this.status("蓝牙通道已连接，正在识别车辆…");
      try {
        await this.precomm();
      } catch (error) {
        if (!this.disconnecting && (this.server || this._boundDevice || this._boundRx)) {
          this.fail(`读取车辆身份失败：${error.message}`);
        } else {
          this.log(`读取车辆身份失败：${error.message}`);
        }
        throw error;
      }
      return this.identity;
    } catch (error) {
      if (this.server || this._boundDevice || this._boundRx || this.pending) {
        this.disconnect(`连接失败：${error.message}`, { silent: true });
      }
      throw error;
    }
  }

  async logGattInventory() {
    try {
      const services = await this.server.getPrimaryServices();
      for (const service of services) {
        this.log(`GATT service ${service.uuid}`);
        try {
          const chars = await service.getCharacteristics();
          for (const char of chars) {
            this.log(`  char ${char.uuid} properties=0x${char.properties.write ? 4 : 0}${char.properties.notify ? 16 : 0}`);
          }
        } catch (error) {
          this.log(`  (characters unavailable: ${error.message})`);
        }
      }
    } catch (error) {
      this.log(`GATT 清单读取失败：${error.message}`);
    }
  }

  disconnect(reason = "已断开车辆连接", options = {}) {
    this.disconnecting = true;
    this.authenticated = false;
    this._freshIdentity = false;
    this.rejectPending(new Error(reason));
    this.detachGattListeners(Boolean(this.server && this.server.connected));
    try {
      if (this.server && this.server.connected) this.server.disconnect();
    } catch (error) {
      this.log(`disconnect: ${error.message}`);
    }
    this.server = null;
    this.tx = null;
    this.rx = null;
    this.receiveBuffer = new Uint8Array(0);
    this.notificationQueue = Promise.resolve();
    this.writeQueue = Promise.resolve();
    if (!options.silent) {
      this.listener.onDisconnected?.(reason);
    }
  }

  handleUnexpectedDisconnect(reason) {
    this.authenticated = false;
    this._freshIdentity = false;
    this.rejectPending(new Error(reason));
    this.detachGattListeners(false);
    this.server = null;
    this.tx = null;
    this.rx = null;
    this.receiveBuffer = new Uint8Array(0);
    this.notificationQueue = Promise.resolve();
    this.writeQueue = Promise.resolve();
    this.listener.onDisconnected?.(reason);
  }

  fail(message) {
    this.log(message);
    this.disconnect(message);
  }

  /* ---------------------------------------------------------------- */
  /* framing helpers                                                  */
  /* ---------------------------------------------------------------- */

  static buildBoardPlainFrame(boardId, command, index, data) {
    if (data.length > 255) throw new Error("IAP 单包数据超过 255 字节");
    return concat(
      new Uint8Array([0x5a, 0xa5, data.length, PROTOCOL2_BT_ID, boardId, command, index]),
      data
    );
  }

  buildBoardPlainFrame(boardId, command, index, data) {
    return NinebotBleClient.buildBoardPlainFrame(boardId, command, index, data);
  }

  nextCounter() {
    const value = this.counter++;
    if (value > 0xffff) throw new Error("Encryption2 计数器已耗尽");
    return value;
  }

  /* ---------------------------------------------------------------- */
  /* writes                                                           */
  /* ---------------------------------------------------------------- */

  async writeWire(bytes, preferNoResponse = false) {
    if (this.debugCaptureBle) this.log(`[tx] ${bytesToHex(bytes)}`);
    if (!this.tx) throw new Error("蓝牙写入通道不可用");
    const task = this.writeQueue.then(
      () => this.rawWrite(bytes, preferNoResponse),
      () => this.rawWrite(bytes, preferNoResponse)
    );
    this.writeQueue = task.catch(() => {});
    return task;
  }

  async rawWrite(bytes, preferNoResponse = false) {
    const tx = this.tx;
    if (!tx) throw new Error("蓝牙写入通道不可用");

    const noResponse = preferNoResponse && tx.properties.writeWithoutResponse;
    if (noResponse) {
      if (typeof tx.writeValueWithoutResponse === "function") await tx.writeValueWithoutResponse(bytes);
      else await tx.writeValue(bytes);
      await sleep(8);
      return;
    }

    if (bytes.length <= 180) {
      if (tx.properties.write) {
        if (typeof tx.writeValueWithResponse === "function") await tx.writeValueWithResponse(bytes);
        else await tx.writeValue(bytes);
      } else if (tx.properties.writeWithoutResponse) {
        if (typeof tx.writeValueWithoutResponse === "function") await tx.writeValueWithoutResponse(bytes);
        else await tx.writeValue(bytes);
        await sleep(4);
      } else {
        throw new Error("TX 特征不支持写入");
      }
      return;
    }

    // Frames are at most 148 bytes, but keep this path for safety.
    for (let offset = 0; offset < bytes.length; offset += 180) {
      const chunk = bytes.subarray(offset, Math.min(offset + 180, bytes.length));
      if (tx.properties.write) {
        if (typeof tx.writeValueWithResponse === "function") await tx.writeValueWithResponse(chunk);
        else await tx.writeValue(chunk);
      } else {
        if (typeof tx.writeValueWithoutResponse === "function") await tx.writeValueWithoutResponse(chunk);
        else await tx.writeValue(chunk);
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* notifications / pending requests                                 */
  /* ---------------------------------------------------------------- */

  async handleNotification(chunk) {
    if (this.debugCaptureBle) this.log(`[rx] ${bytesToHex(chunk)}`);
    const merged = new Uint8Array(this.receiveBuffer.length + chunk.length);
    merged.set(this.receiveBuffer);
    merged.set(chunk, this.receiveBuffer.length);
    this.receiveBuffer = merged;

    let offset = 0;
    while (this.receiveBuffer.length - offset >= 3) {
      const all = this.receiveBuffer;
      if (all[offset] !== 0x5a || all[offset + 1] !== 0xa5) {
        offset++;
        continue;
      }
      const payloadLength = all[offset + 2];
      const wireLength = payloadLength + 13;
      if (all.length - offset < wireLength) break;
      const frame = all.slice(offset, offset + wireLength);
      offset += wireLength;
      await this.dispatchFrame(frame);
    }
    this.receiveBuffer = this.receiveBuffer.slice(offset);
  }

  async dispatchFrame(wireFrame) {
    const request = this.pending;
    if (!request) return;

    let plain;
    if (request.initial) {
      plain = this.encryption.decryptInitial(wireFrame);
    } else {
      const decoded = await this.encryption.decryptFrame(wireFrame);
      if (!decoded.valid) {
        if (!request.failOnTimeout) {
          this.receiveBuffer = new Uint8Array(0);
          this.rejectPending(new Error("车辆响应 MAC 校验失败（本机密钥可能已失效）"));
          return;
        }
        throw new Error("车辆响应 MAC 校验失败");
      }
      if (decoded.counter <= this.highestReceived) return;
      this.highestReceived = decoded.counter;
      this.counter = Math.max(this.counter, decoded.counter + 1);
      plain = decoded.plain;
    }

    if (plain.length < 7 || plain.length !== (plain[2] & 0xff) + 7) {
      if (!request.failOnTimeout) {
        this.receiveBuffer = new Uint8Array(0);
        this.rejectPending(new Error("车辆响应长度字段不一致"));
        return;
      }
      throw new Error("车辆响应长度字段不一致");
    }
    if (request.predicate(plain)) {
      this.clearPending();
      request.resolve(plain);
    } else if (request.interim) {
      request.interim(plain);
    }
  }

  clearPending() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending = null;
  }

  rejectPending(error) {
    const request = this.pending;
    if (!request) return;
    clearTimeout(request.timer);
    this.pending = null;
    request.reject(error);
  }

  newPending(predicate, timeoutMs, initial, interim, failOnTimeout = true) {
    if (this.pending) throw new Error("上一条 BLE 请求尚未完成");
    return new Promise((resolve, reject) => {
      const request = {
        predicate,
        initial,
        failOnTimeout,
        resolve,
        reject,
        interim,
        timer: null
      };
      this.pending = request;
      request.timer = setTimeout(() => {
        if (this.pending !== request) return;
        this.pending = null;
        if (failOnTimeout) {
          reject(new Error("车辆响应超时；连接已停止以确保状态确定"));
          this.fail("车辆响应超时，已断开连接");
        } else {
          reject(new Error("TIMEOUT"));
        }
      }, timeoutMs);
    });
  }

  async requestInitial(plain, predicate, timeoutMs, interim, failOnTimeout = true) {
    const promise = this.newPending(predicate, timeoutMs, true, interim, failOnTimeout);
    try {
      await this.writeWire(this.encryption.encryptInitial(plain));
    } catch (error) {
      this.rejectPending(error);
      promise.catch(() => {});
      throw error;
    }
    return promise;
  }

  async requestSession(plain, predicate, timeoutMs, interim, preferNoResponse = false, failOnTimeout = true) {
    const promise = this.newPending(predicate, timeoutMs, false, interim, failOnTimeout);
    try {
      const counter = this.nextCounter();
      const wire = await this.encryption.encryptFrame(counter, plain);
      await this.writeWire(wire, preferNoResponse);
    } catch (error) {
      this.rejectPending(error);
      promise.catch(() => {});
      throw error;
    }
    return promise;
  }

  async sendEncryptedNoWait(plain, preferNoResponse = false) {
    const counter = this.nextCounter();
    const wire = await this.encryption.encryptFrame(counter, plain);
    await this.writeWire(wire, preferNoResponse);
  }

  /* ---------------------------------------------------------------- */
  /* authentication                                                   */
  /* ---------------------------------------------------------------- */

  async precommWithBoard(board, timeoutMs = 6000, failOnTimeout = true) {
    const plain = new Uint8Array([0x5a, 0xa5, 0x00, PROTOCOL2_BT_ID, board & 0xff, 0x5b, 0x00]);
    return await this.requestInitial(
      plain,
      (f) => f.length >= 37 && f[3] === (board & 0xff) && f[5] === 0x5b,
      timeoutMs,
      null,
      failOnTimeout
    );
  }

  async precomm(options = {}) {
    const failOnTimeout = options.failOnTimeout !== false;
    let frame;
    let board = 0x04;
    if (this.authBoardMode === "0x09") {
      board = 0x09;
      frame = await this.precommWithBoard(0x09, 6000, failOnTimeout);
    } else if (this.authBoardMode === "0x04") {
      board = 0x04;
      frame = await this.precommWithBoard(0x04, 6000, failOnTimeout);
    } else if (this.identity?.authBoard === 0x09) {
      try {
        board = 0x09;
        frame = await this.precommWithBoard(0x09, 3500, false);
      } catch (error) {
        if (error?.message === "TIMEOUT" && this.server && this.server.connected) {
          this.log("0x09 握手无应答，自动尝试 0x04 (BLE)…");
          this.receiveBuffer = new Uint8Array(0);
          board = 0x04;
          frame = await this.precommWithBoard(0x04, 4500, failOnTimeout);
        } else {
          throw error;
        }
      }
    } else {
      try {
        board = 0x04;
        frame = await this.precommWithBoard(0x04, 3500, false);
      } catch (error) {
        if (error?.message === "TIMEOUT" && this.server && this.server.connected) {
          this.log("0x04 握手无应答，自动尝试 0x09 (VCU/中控)…");
          this.receiveBuffer = new Uint8Array(0);
          board = 0x09;
          frame = await this.precommWithBoard(0x09, 4500, failOnTimeout);
        } else {
          throw error;
        }
      }
    }
    this.authBoard = board;
    const savedKey = frame[6] !== 0;
    const authParameter = frame.slice(7, 23);
    const serialBytes = frame.slice(23, 37);
    const serial = new TextDecoder("ascii")
      .decode(serialBytes)
      .replace(/\0/g, "")
      .trim()
      .toUpperCase();
    if (!/^[A-Z0-9_-]{8,14}$/.test(serial)) {
      this.log(`无效序列号原始字节: ${bytesToHex(serialBytes)}`);
      throw new Error("车辆未返回有效的序列号");
    }
    this.identity = {
      savedKey,
      authParameter,
      serialBytes,
      serial,
      authBoard: this.authBoard
    };
    this._freshIdentity = true;
    this.log(
      `Vehicle identity serial=${serial.slice(0, 2)}****${serial.slice(-4)} saved_key=${savedKey} auth_board=0x${this.authBoard.toString(16).padStart(2, "0")}`
    );
    this.listener.onIdentity?.(this.identity);
    return this.identity;
  }

  async login(key16, options = {}) {
    const disconnectOnFail = options.disconnectOnFail === true;
    const identity =
      this.identity && this._freshIdentity
        ? this.identity
        : await this.precomm({ failOnTimeout: disconnectOnFail });
    if (!identity.savedKey) throw new Error("车辆没有已保存的 BLE 密码，请先临时配对");
    this._freshIdentity = false;
    this.receiveBuffer = new Uint8Array(0);
    await this.encryption.establish(key16, identity.authParameter);
    this.counter = 2;
    this.highestReceived = -1;
    await this.authenticate(identity.serialBytes, {
      disconnectOnFail,
      timeoutMs: options.timeoutMs ?? 6000
    });
  }

  async pair() {
    const identity = this.identity || (await this.precomm());
    this._freshIdentity = false;
    const board = identity.authBoard || this.authBoard || 0x04;
    const secret = randomBytes(32);
    this.receiveBuffer = new Uint8Array(0);
    await this.encryption.establish(secret.slice(0, 16), identity.authParameter);
    this.counter = 2;
    this.highestReceived = -1;

    this.status("正在准备临时配对…");
    for (let index = 0; index < 3; index++) {
      await this.sendEncryptedNoWait(
        concat(new Uint8Array([0x5a, 0xa5, 0x0e, PROTOCOL2_BT_ID, board, 0x5d, 0x00]), identity.serialBytes)
      );
      if (index < 2) await sleep(510);
    }

    await this.encryption.establishPairing(identity.authParameter);
    this.highestReceived = -1;

    this.status("配对请求已发送，请在车辆按键上确认…");
    const reply = await this.requestSession(
      concat(new Uint8Array([0x5a, 0xa5, 0x20, PROTOCOL2_BT_ID, board, 0x5c, 0x00]), secret),
      (f) => f.length >= 7 && f[3] === board && f[5] === 0x5c && f[6] !== 0,
      60000,
      (f) => {
        if (f[6] === 0) {
          this.status("请在车辆按键上确认配对，最多等待 60 秒…");
        }
      }
    );
    if (reply[6] !== 1) throw new Error("车辆拒绝临时配对");

    await this.encryption.establish(secret.slice(0, 16), identity.authParameter);
    await this.authenticate(identity.serialBytes);
    return secret.slice(0, 16);
  }

  async authenticate(serialBytes, options = {}) {
    const board = this.authBoard || 0x04;
    const disconnectOnFail = options.disconnectOnFail !== false;
    const timeoutMs = options.timeoutMs ?? 6000;
    try {
      const reply = await this.requestSession(
        concat(new Uint8Array([0x5a, 0xa5, 0x0e, PROTOCOL2_BT_ID, board, 0x5d, 0x00]), serialBytes),
        (f) => f.length >= 7 && f[3] === board && f[5] === 0x5d,
        timeoutMs,
        null,
        false,
        disconnectOnFail
      );
      if (reply[6] !== 1) throw new Error("车辆拒绝认证");
      this.authenticated = true;
      this.listener.onAuthenticated?.();
    } catch (error) {
      if (error?.message === "TIMEOUT") {
        throw new Error("认证超时（本机保存的密钥可能已失效，请重新临时配对）");
      }
      throw error;
    }
  }

  /* ---------------------------------------------------------------- */
  /* RGB handlebar light                                              */
  /* ---------------------------------------------------------------- */

  async setHandleRgbColors(rgb1, rgb2, options = {}) {
    if (!this.authenticated) throw new Error("车辆尚未完成 Encryption2 认证");
    if (this.otaInProgress) throw new Error("已有 OTA 或诊断操作正在执行");
    if (!rgb1 || !rgb2 || rgb1.length !== 4 || rgb2.length !== 4) {
      throw new Error("灯条颜色必须为 4 字节 RGBA/RGBW 数据");
    }
    if (this.pending) throw new Error("上一条 BLE 请求尚未完成");
    const mode = options.mode || "auto";
    const modes =
      mode === "with-response" ? [false] : mode === "no-response" ? [true] : [true];
    this.otaInProgress = true;
    try {
      for (let index = 0; index < modes.length; index++) {
        const preferNoResponse = modes[index];
        await this.sendEncryptedNoWait(
          this.buildBoardPlainFrame(DIS_BOARD_ID, CMD_WRITE_NR, DIS_HANDLE_RGB1_INDEX, rgb1),
          preferNoResponse
        );
        // Match the Android client: wait for the GATT callback (up to 250 ms)
        // before the next handlebar-light write.
        await sleep(HANDLE_RGB_GATT_WAIT_MS);
        await sleep(HANDLE_RGB_WRITE_INTERVAL_MS);
        await this.sendEncryptedNoWait(
          this.buildBoardPlainFrame(DIS_BOARD_ID, CMD_WRITE_NR, DIS_HANDLE_RGB2_INDEX, rgb2),
          preferNoResponse
        );
        await sleep(HANDLE_RGB_GATT_WAIT_MS);
        if (index < modes.length - 1) await sleep(250);
      }
    } finally {
      this.otaInProgress = false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* 以下为本工程追加的便捷方法（不改动上面的原始逻辑）                    */
  /* ---------------------------------------------------------------- */

  /** 读 BFG 计量模块状态：profile / SOC / 容量 + 仪表电压配置 */
  async readBfgState() {
    const profile = (await this.readBfgRegister(0x00, 1))[0];
    const soc = (await this.readBfgRegister(0x02, 1))[0];
    const capacityBytes = await this.readBfgRegister(0x1c, 2);
    const capacity = (capacityBytes[0] & 0xff) | ((capacityBytes[1] & 0xff) << 8);

    let voltageConfig = null;
    let meterVersion = null;
    try {
      const v = await this.readDisRegister(0x92, 2);
      voltageConfig = (v[0] & 0xff) | ((v[1] & 0xff) << 8);
    } catch (error) {
      this.log(`DIS 0x92 读取失败: ${error.message}`);
    }
    try {
      const m = await this.readDisRegister(0x3d, 2);
      meterVersion = (m[0] & 0xff) | ((m[1] & 0xff) << 8);
    } catch (error) {
      this.log(`DIS 0x3D 读取失败: ${error.message}`);
    }
    return { profile, soc, capacity, voltageConfig, meterVersion };
  }

  /** 调试台：把一段明文帧直接发出去（用当前会话加密） */
  async sendRawPlain(plain) {
    if (!this.authenticated) throw new Error("车辆尚未完成 Encryption2 认证");
    await this.sendEncryptedNoWait(plain, true);
  }

  /** 统一 OTA 入口：boardId 为 0x01(DIS) 或 0x23(TFT) */
  async flash(boardId, firmware, listener) {
    if (boardId === TFT_BOARD_ID) return this.startTftOta(firmware, listener);
    return this.startDisOta(firmware, listener);
  }

  /* ---------------------------------------------------------------- */
  /* BFG metering module (0x10)                                       */
  /* ---------------------------------------------------------------- */

  static buildRegisterReadFrame(module, index, length) {
    return new Uint8Array([0x5a, 0xa5, 0x01, 0x3e, module, 0x01, index, length]);
  }

  async readRegister(module, index, length = 2) {
    const plain = NinebotBleClient.buildRegisterReadFrame(module, index, length);
    const response = await this.requestSession(
      plain,
      (f) =>
      f.length >= 7 + length &&
      f[3] === module &&
      f[4] === 0x3e &&
      f[5] === 0x04 &&
      f[6] === (index & 0xff),
      4000,
      null,
      true
    );
    return response.slice(7, 7 + length);
  }

  readBfgRegister(index, length = 2) {
    return this.readRegister(0x10, index, length);
  }

  readDisRegister(index, length = 2) {
    return this.readRegister(0x01, index, length);
  }

  /** 只读探测寄存器：超时不断开连接，供全模块诊断与调试台使用 */
  async probeRegister(module, index, length = 2, timeoutMs = 1500) {
    const t0 = Date.now();
    if (!this.authenticated || !this.server || !this.server.connected) {
      return {
        ok: false,
        data: null,
        reason: "disconnected",
        error: "未认证或已断开",
        elapsedMs: 0
      };
    }
    const plain = NinebotBleClient.buildRegisterReadFrame(module, index, length);
    try {
      const response = await this.requestSession(
        plain,
        (f) =>
          f.length >= 7 &&
          f[3] === (module & 0xff) &&
          f[4] === 0x3e &&
          f[5] === 0x04 &&
          f[6] === (index & 0xff),
        timeoutMs,
        null,
        true,
        false
      );
      return {
        ok: true,
        data: response.slice(7),
        elapsedMs: Date.now() - t0
      };
    } catch (error) {
      const msg = error?.message || String(error);
      const reason =
        msg === "TIMEOUT"
          ? "timeout"
          : !this.server || !this.server.connected
            ? "disconnected"
            : "error";
      return {
        ok: false,
        data: null,
        reason,
        error: msg,
        elapsedMs: Date.now() - t0
      };
    }
  }

  async writeBfgProfile(profile) {
    if (!this.authenticated) throw new Error("车辆尚未完成 Encryption2 认证");
    if (this.pending) throw new Error("上一条 BLE 请求尚未完成");
    const value = profile & 0xff;
    const plain = new Uint8Array([0x5a, 0xa5, 0x01, 0x3e, 0x10, 0x02, 0x00, value]);
    // The original Android tool does not trust the write ACK: it sends the
    // command and verifies with a fresh read, so a lost ACK cannot cause a
    // second write.
    await this.sendEncryptedNoWait(plain, true);
    await sleep(2400);
    const readback = await this.readBfgRegister(0x00, 1);
    if (readback[0] !== value) {
      throw new Error(
        `Profile 回读不一致：目标 0x${value.toString(16).toUpperCase()}，实际 0x${readback[0]
        .toString(16)
        .toUpperCase()}`
      );
    }
    return readback[0];
  }

  /* ---------------------------------------------------------------- */
  /* IAP helpers                                                      */
  /* ---------------------------------------------------------------- */

  static isMatchingIapAck(frame, minimumAckIndex) {
    if (minimumAckIndex < 0 || frame[6] !== 0) return true;
    if (frame.length < 11) return true;
    return readI32LE(frame, 7) >= minimumAckIndex;
  }

  async sendBoardIapAndWait(boardId, command, index, data, timeoutMs, stage, minimumAckIndex) {
    const plain = this.buildBoardPlainFrame(boardId, command, index, data);
    try {
      return await this.requestSession(
        plain,
        (f) =>
        f.length >= 7 &&
        f[3] === boardId &&
        f[4] === PROTOCOL2_BT_ID &&
        f[5] >= CMD_IAP_BEGIN &&
        f[5] <= 11 &&
        NinebotBleClient.isMatchingIapAck(f, minimumAckIndex),
        timeoutMs
      );
    } catch (error) {
      throw new Error(`${stage} 失败：${error.message}`);
    }
  }

  async sendBoardIapNoWait(boardId, command, index, data) {
    await this.sendEncryptedNoWait(this.buildBoardPlainFrame(boardId, command, index, data), true);
  }

  static requireIapSuccess(response, stage) {
    if (!response || response.length < 7) throw new Error(`${stage} 应答过短`);
    const status = response[6];
    if (status !== 0) throw new Error(`${stage} 被设备拒绝，status=${status}`);
  }

  static iapPayload(response) {
    if (!response || response.length <= 7) return new Uint8Array(0);
    return response.slice(7);
  }

  /* ---------------------------------------------------------------- */
  /* DIS OTA                                                          */
  /* ---------------------------------------------------------------- */

  async startDisOta(firmware, listener) {
    if (!this.authenticated) throw new Error("车辆尚未完成 Encryption2 认证");
    if (this.otaInProgress) throw new Error("已有 OTA 或诊断操作正在执行");
    if (!firmware || firmware.length === 0) throw new Error("DIS 固件为空");
    this.otaInProgress = true;
    try {
      await this.runDisOta(firmware, listener);
    } finally {
      this.otaInProgress = false;
    }
  }

  async runDisOta(firmware, otaListener) {
    const crc = calculateIapCrc(firmware);
    const packetCount = Math.ceil(firmware.length / DIS_IAP_LENGTH);
    otaListener?.onStage(
      `DIS OTA：trans_mode=1，IAP BEGIN，size=${firmware.length}，packets=${packetCount}`
    );

    const beginResponse = await this.sendBoardIapAndWait(
      DIS_BOARD_ID,
      CMD_IAP_BEGIN,
      0,
      u32le(firmware.length),
      DIS_BEGIN_TIMEOUT_MS,
      "DIS IAP BEGIN",
      -1
    );
    NinebotBleClient.requireIapSuccess(beginResponse, "DIS IAP BEGIN");

    let retryCount = 0;
    for (let packetIndex = 0; packetIndex < packetCount; packetIndex++) {
      const offset = packetIndex * DIS_IAP_LENGTH;
      const length = Math.min(DIS_IAP_LENGTH, firmware.length - offset);
      const chunk = new Uint8Array(DIS_IAP_LENGTH);
      chunk.set(firmware.subarray(offset, offset + length));

      const response = await this.sendBoardIapAndWait(
        DIS_BOARD_ID,
        CMD_IAP_WRITE,
        packetIndex & 0xff,
        chunk,
        DIS_WRITE_TIMEOUT_MS,
        `DIS IAP WRITE ${packetIndex}`,
        -1
      );
      const status = response[6];
      if (status === 5 && retryCount < 3) {
        retryCount++;
        packetIndex--;
        otaListener?.onStage(`DIS 请求重传，第 ${packetIndex + 1} 包，重试 ${retryCount}/3`);
        continue;
      }
      if (status !== 0) {
        throw new Error(`DIS IAP WRITE 失败，status=${status}，packet=${packetIndex}`);
      }
      retryCount = 0;
      const completed = packetIndex + 1;
      const percent = Math.min(99, Math.floor((completed * 100) / packetCount));
      otaListener?.onProgress(percent, completed, packetCount);
    }

    otaListener?.onStage(`DIS 分包完成，发送 IAP CRC 0x${crc.toString(16).toUpperCase().padStart(8, "0")}`);
    const crcResponse = await this.sendBoardIapAndWait(
      DIS_BOARD_ID,
      CMD_IAP_CRC,
      0,
      u32le(crc),
      DIS_CRC_TIMEOUT_MS,
      "DIS IAP CRC",
      -1
    );
    NinebotBleClient.requireIapSuccess(crcResponse, "DIS IAP CRC");

    otaListener?.onStage("DIS IAP CRC 成功，发送 IAP RESET");
    await this.sendBoardIapNoWait(DIS_BOARD_ID, CMD_IAP_RESET, 0, new Uint8Array(0));
    await sleep(IAP_RESET_SETTLE_MS);
    otaListener?.onProgress(100, packetCount, packetCount);
    otaListener?.onStage("DIS OTA 完成；若蓝牙断开，等待仪表重启");
  }

  /* ---------------------------------------------------------------- */
  /* TFT OTA                                                          */
  /* ---------------------------------------------------------------- */

  async startTftOta(firmware, listener) {
    if (!this.authenticated) throw new Error("车辆尚未完成 Encryption2 认证");
    if (this.otaInProgress) throw new Error("已有固件操作正在执行");
    if (!firmware || firmware.length === 0) throw new Error("TFT 固件为空");
    this.otaInProgress = true;
    try {
      await this.runTftOta(firmware, listener);
    } finally {
      this.otaInProgress = false;
    }
  }

  async runTftOta(firmware, otaListener) {
    const firmwareMd5 = md5(firmware);
    const crc = calculateIapCrc(firmware);
    const beginPayload = concat(u32le(firmware.length), firmwareMd5);

    otaListener?.onStage(`TFT OTA：trans_mode=5，IAP BEGIN，size=${firmware.length}`);
    const beginResponse = await this.sendBoardIapAndWait(
      TFT_BOARD_ID,
      CMD_IAP_BEGIN,
      0,
      beginPayload,
      TFT_BEGIN_TIMEOUT_MS,
      "TFT IAP BEGIN",
      -1
    );
    NinebotBleClient.requireIapSuccess(beginResponse, "TFT IAP BEGIN");

    const beginData = NinebotBleClient.iapPayload(beginResponse);
    const newProtocol = beginData.length >= 3;
    const responsePacketCount = newProtocol ? readU16LE(beginData, 1) : 0;
    let resumeIndex = 0;
    if (newProtocol && beginData.length >= 7 && (beginData[6] & 0x80) === 0) {
      resumeIndex = readI32LE(beginData, 3);
    }

    const packetCount = Math.ceil(firmware.length / TFT_IAP_LENGTH);
    let packetIndex = resumeIndex > 0 ? resumeIndex + 1 : 0;
    if (packetIndex < 0 || packetIndex > packetCount) {
      throw new Error(`TFT 断点索引非法：${resumeIndex}/${packetCount}`);
    }
    otaListener?.onStage(
      `TFT IAP BEGIN 成功；responsePackCount=${responsePacketCount}，resumeIndex=${resumeIndex}，共 ${packetCount} 包`
    );

    let retryCount = 0;
    let lastPercent = -1;
    while (packetIndex < packetCount) {
      const offset = packetIndex * TFT_IAP_LENGTH;
      const length = Math.min(TFT_IAP_LENGTH, firmware.length - offset);
      const chunk = firmware.slice(offset, offset + length);
      const needResponse = !newProtocol ||
        responsePacketCount === 0 ||
        (packetIndex + 1) % responsePacketCount === 0 ||
        packetIndex === packetCount - 1;
      const indexField = !newProtocol ?
        packetIndex & 0xff :
        responsePacketCount > 0 ?
        packetIndex % responsePacketCount :
        0;

      let ackStatus = 0;
      let acknowledgedIndex = packetIndex;
      if (needResponse) {
        const minimumAckIndex =
          newProtocol && responsePacketCount > 0 ?
          Math.max(0, packetIndex - responsePacketCount + 1) :
          packetIndex;
        const response = await this.sendBoardIapAndWait(
          TFT_BOARD_ID,
          CMD_IAP_WRITE,
          indexField & 0xff,
          chunk,
          TFT_WRITE_TIMEOUT_MS,
          `TFT IAP WRITE ${packetIndex}`,
          minimumAckIndex
        );
        ackStatus = response[6];
        const responseData = NinebotBleClient.iapPayload(response);
        if (responseData.length >= 4) {
          acknowledgedIndex = readI32LE(responseData, 0);
        }
      } else {
        await this.sendBoardIapNoWait(TFT_BOARD_ID, CMD_IAP_WRITE, indexField & 0xff, chunk);
      }

      if (ackStatus === 5 && retryCount < 3) {
        retryCount++;
        packetIndex =
          acknowledgedIndex >= 0 && acknowledgedIndex < packetCount ?
          acknowledgedIndex + 1 :
          packetIndex + 1;
        otaListener?.onStage(`TFT 请求重传；已重试 ${retryCount}/3，从包 ${packetIndex} 继续`);
        continue;
      }
      if (ackStatus !== 0) {
        throw new Error(`TFT IAP WRITE 失败，status=${ackStatus}，packet=${packetIndex}`);
      }

      retryCount = 0;
      packetIndex++;
      const percent = Math.min(99, Math.floor((packetIndex * 100) / packetCount));
      if (percent !== lastPercent || packetIndex === packetCount) {
        otaListener?.onProgress(percent, packetIndex, packetCount);
        lastPercent = percent;
      }
      if (packetIndex < packetCount) await sleep(TFT_SMALL_PACKET_INTERVAL_MS);
    }

    otaListener?.onStage(
      `TFT 分包完成，发送 IAP CRC 0x${crc.toString(16).toUpperCase().padStart(8, "0")}`
    );
    const crcResponse = await this.sendBoardIapAndWait(
      TFT_BOARD_ID,
      CMD_IAP_CRC,
      0,
      u32le(crc),
      TFT_CRC_TIMEOUT_MS,
      "TFT IAP CRC",
      -1
    );
    NinebotBleClient.requireIapSuccess(crcResponse, "TFT IAP CRC");

    otaListener?.onStage("TFT IAP CRC 成功，发送 IAP RESET");
    await this.sendBoardIapNoWait(TFT_BOARD_ID, CMD_IAP_RESET, 0, new Uint8Array(0));
    await sleep(IAP_RESET_SETTLE_MS);
    otaListener?.onProgress(100, packetCount, packetCount);
    otaListener?.onStage("TFT OTA 完成；若蓝牙断开，等待仪表重启");
  }
}

const NinebotUuids = {
  SERVICE_NORDIC: UUID_SERVICE_NORDIC,
  TX_NORDIC: UUID_TX_NORDIC,
  RX_NORDIC: UUID_RX_NORDIC,
  SERVICE_NINEBOT: UUID_SERVICE_NINEBOT,
  TX_NINEBOT: UUID_TX_NINEBOT,
  RX_NINEBOT: UUID_RX_NINEBOT,
};
export {
  NinebotBleClient,
  NinebotUuids,
};
