import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { host: "127.0.0.1", port: 0 },
});
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(7000);
  await page.addInitScript(() => {
    const library = { id: "fixture", name: "Fixture", path: "C:/test", online: true, default: true, quota_bytes: 0 };
    const ok = data => ({ ok: true, data });
    window.pywebview = { api: { async call(action,p={}) {
      if (action === "bootstrap" || action === "snapshot") return ok({
        version: "fixture", settings: { theme: "light", accent: "#397863", interface_style: "studio" },
        libraries: [library], default_library: library.id, has_credentials: true, credential_error: "",
        tasks: [], counts: { all: 0, completed: 0, pending: 0, ignored: 0 },
        total: 0, offset: 0, busy: false,
      });
      if (action === "similar_scan") {
        const pic = {title:"test",width:100,height:80,tags:["sample"],source:"引用",refs:1,size:40};
        return ok({scanned:2,skipped:0,total:1,pairs:[[{...pic,id:1},{...pic,id:2}]]});
      }
      if (action === "similar_mark") return ok(true);
      if (action === "metadata_preview") return ok({token:"once",matched:3,missing:1,conflicts:0,changes:1,tags:1,groups:0,pages:0,scores:0});
      if (action === "metadata_apply") return ok({changes:1});
      if (action === "file_batch_status") return ok(window.task);
      if (action === "file_batch") {
        if(p.action==="preview")window.task={stage:"ready",kind:p.kind,library:"fixture",token:"plan",items:p.kind==="clean"?[
          {id:4,label:"old.mp4",group:{id:1,title:"pair",size:2},choices:[{label:"移除本库关联"}]}]:[
          {id:4,label:"old.mp4",choices:[{label:"new.mp4"}]},
          {id:5,label:"other.mp4",choices:[{label:"one.mp4"},{label:"two.mp4"}]}]};
        if(p.action==="apply") window.task={...window.task,stage:"finished",done:Object.keys(p.choices).length,items:[],undo:true};
        if(p.action==="dismiss")window.task=null;
        return ok(true);
      }
      if (action === "file_auto_configure") {
        window.auto={enabled:p.action!=="disable",paused:p.action==="pause",ready:true,shared:true,share:false,folder:"test"};
        return ok(true);
      }
      if (action === "file_status") return ok({auto:window.auto||{enabled:false,shared:true},trash:2,revision:1,total:p.library_id?26:1,offset:p.offset||0,selection:[4,5],items:[
        {state:"missing",label:"test-only.mp4",library:"fixture",entry:3,location:p.offset?5:4,selectable:true,removable:true}]});
      if (action === "poll") return ok({ events: [], busy: false });
      if (action === "filters") return ok({ items: [], total: 0, all_total: 0, offset: 0 });
      return ok(null);
    } } };
  });
  const port = server.httpServer.address().port;
  await page.goto("http://127.0.0.1:" + port + "/?desktop=1");
  await page.getByRole("button", { name: "媒体工具", exact: true }).click();
  const migration = page.getByRole("button", { name: "媒体库迁移", exact: true });
  const duplicate = page.getByRole("button", { name: "重复文件", exact: true });
  const preview = page.getByRole("heading", { name: "预览缓存", exact: true }).locator("..");
  await preview.waitFor();
  const files = page.getByRole("region",{name:"文件状态"});
  await files.getByText("文件缺失",{exact:true}).waitFor();
  await files.getByText(/垃圾库保留中.*2/).click();
  await files.getByRole("button",{name:"前往垃圾库"}).waitFor();
  await files.getByRole("button",{name:"重新定位"}).waitFor();
  await files.getByRole("button",{name:"移除失效记录"}).waitFor();
  await files.getByLabel("文件状态媒体库").selectOption("fixture");
  await files.getByText(/新文件自动入库 · 仅提醒/).click();
  page.once("dialog",dialog=>dialog.accept());
  await files.getByText("监控整个媒体库").click();
  await files.getByText("允许新内容自动共享").waitFor();
  await files.getByText("暂停自动入库").click();
  await files.getByText("继续自动入库").waitFor();
  await files.getByText("关闭自动入库").click();
  await files.getByText(/新文件自动入库 · 仅提醒/).click();
  await files.getByText("选择本页").click();
  await files.getByText("下一页").click();
  await files.getByLabel("选择记录 26").check();
  await files.getByText("取消选择（2）").click();
  await files.getByText("选择全部可处理项").click();
  await files.getByText("取消选择（2）").waitFor();
  await files.getByText("批量重新定位").click();
  await files.getByText("确认定位（1）").waitFor();
  await files.getByLabel("候选 2").selectOption("1");
  await files.getByText("确认定位（2）").click();
  await files.getByText(/成功 2 项/).waitFor();
  await files.getByText("撤销本批").waitFor();
  await files.getByText("收起结果").click();
  await files.getByText("选择本页").click();
  await files.getByText("批量清理失效记录").click();
  await files.getByText(/将解散 1 个/).waitFor();
  page.once("dialog",dialog=>dialog.dismiss());
  await files.getByText("确认清理（1）").click();
  page.once("dialog",dialog=>dialog.accept());
  await files.getByText("确认清理（1）").click();
  await files.getByText(/成功 1 项/).waitFor();
  await files.getByText("收起结果").click();
  const backup = page.getByRole("region",{name:"整理清单"});
  await backup.getByText("恢复预演").click();
  await backup.getByText(/匹配 3.*缺失 1/).waitFor();
  await backup.getByText("取消").click();
  assert.equal(await backup.getByText("确认写入").count(),0);
  await backup.getByText("恢复预演").click();
  await backup.getByText("确认写入").click();
  await backup.getByText("已写入 1 项改动").waitFor();
  await page.getByRole("button",{name:"扫描相似图片"}).click();
  await page.getByText("标为不同版本").click();
  await page.getByText("撤销标记").click();
  await page.getByText("不再提示这对").waitFor();
  const token = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--space-4")));
  const bounds = async () => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    return Promise.all([migration.boundingBox(), duplicate.boundingBox(), preview.boundingBox()]);
  };
  const same = (left, right) => assert.ok(Math.abs(left - right) < 1, left + " should equal " + right);
  {
    const [a, b, c] = await bounds();
    same(a.y, b.y);
    same(b.x - (a.x + a.width), token);
    same(c.y - Math.max(a.y + a.height, b.y + b.height), token);
    same(c.x, a.x);
    same(c.x + c.width, b.x + b.width);
  }
  await page.setViewportSize({ width: 700, height: 900 });
  {
    const [a, b, c] = await bounds();
    same(a.x, b.x);
    same(a.width, b.width);
    same(b.y - (a.y + a.height), token);
    same(c.y - (b.y + b.height), token);
    same(c.x, a.x);
    same(c.width, a.width);
  }
  console.log("PASS media-tool entries sit side by side on wide screens and stack with standard gaps on narrow screens");
} finally {
  await browser?.close();
  await server.close();
}
