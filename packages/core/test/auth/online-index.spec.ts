import { describe, expect, it, vi } from "vitest";
import { DEFAULT_XLT_TOKEN_CONFIG } from "../../src/config/xlt-token-config.js";
import { MemoryStore } from "../../src/store/memory-store.js";
import { createStpLogic } from "../helpers/setup-stp-logic.js";

describe("大规模在线用户检索优化（onlineIndexEnabled）", () => {
  it("开启 onlineIndexEnabled 后，登录、多端、登出、踢下线准确维护在线列表且不触发 store.scan", async () => {
    const store = new MemoryStore();
    const scanSpy = vi.spyOn(store, "scan");

    const { logic } = createStpLogic({
      store,
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        onlineIndexEnabled: true,
      },
    });

    // 初始为空
    await expect(logic.getOnlineCount()).resolves.toBe(0);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual([]);

    // 多用户登录 + 同用户多端登录（不重复计入在线索引）
    const u1Pc = await logic.login("u1", { device: "pc" });
    await logic.login("u1", { device: "mobile" });
    await logic.login("u2", { device: "pc" });
    await logic.login("u3", { device: "web" });

    await expect(logic.getOnlineCount()).resolves.toBe(3);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual(["u1", "u2", "u3"]);
    await expect(logic.getOnlineLoginIds({ page: 0, pageSize: 2 })).resolves.toEqual(["u1", "u2"]);
    await expect(logic.getOnlineLoginIds({ page: 1, pageSize: 2 })).resolves.toEqual(["u3"]);

    // u1 仅登出一个设备时仍保持在线
    await logic.logout(u1Pc);
    await expect(logic.getOnlineCount()).resolves.toBe(3);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual(["u1", "u2", "u3"]);

    // u1 最后一个设备被踢下线后从在线索引移除
    await logic.kickout("u1", "mobile");
    await expect(logic.getOnlineCount()).resolves.toBe(2);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual(["u2", "u3"]);

    // logoutByLoginId 清空 u2 并从在线索引移除
    await logic.logoutByLoginId("u2");
    await expect(logic.getOnlineCount()).resolves.toBe(1);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual(["u3"]);

    // forceLogout 清空 u3，索引键同步清空
    await logic.forceLogout("u3");
    await expect(logic.getOnlineCount()).resolves.toBe(0);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual([]);
    await expect(
      store.get(`${DEFAULT_XLT_TOKEN_CONFIG.tokenName}:login:online-index`),
    ).resolves.toBeNull();

    // 全流程从未触发 store.scan
    expect(scanSpy).not.toHaveBeenCalled();
  });

  it("开启 onlineIndexEnabled 且 deviceConcurrent=false 时，_kickoutAllDevices 与重新登录保持索引一致", async () => {
    const store = new MemoryStore();
    const scanSpy = vi.spyOn(store, "scan");

    const { logic } = createStpLogic({
      store,
      config: {
        ...DEFAULT_XLT_TOKEN_CONFIG,
        deviceConcurrent: false,
        onlineIndexEnabled: true,
      },
    });

    await logic.login("u1", { device: "pc" });
    await logic.login("u1", { device: "mobile" });

    await expect(logic.getOnlineCount()).resolves.toBe(1);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual(["u1"]);

    await logic._kickoutAllDevices("u1");
    await expect(logic.getOnlineCount()).resolves.toBe(0);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual([]);
    expect(scanSpy).not.toHaveBeenCalled();
  });

  it("默认关闭 onlineIndexEnabled 时保持原有 scanStoreKeys 逻辑且不写在线索引键", async () => {
    const store = new MemoryStore();
    const scanSpy = vi.spyOn(store, "scan");

    const { logic } = createStpLogic({ store });

    await logic.login("u1", { device: "pc" });
    await expect(logic.getOnlineCount()).resolves.toBe(1);
    await expect(logic.getOnlineLoginIds()).resolves.toEqual(["u1"]);
    await expect(
      store.get(`${DEFAULT_XLT_TOKEN_CONFIG.tokenName}:login:online-index`),
    ).resolves.toBeNull();
    expect(scanSpy).toHaveBeenCalled();
  });
});
