"use strict";
const Router = (() => {
  const base = "https://openrouter.ai/api/v1";
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function request(path, key, body, binary = false) {
    const headers = {};
    if (key) headers.Authorization = "Bearer " + key;
    if (body) headers["Content-Type"] = "application/json";
    const response = await fetch(base + path, {
      method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
      credentials: "omit", signal: AbortSignal.timeout(body ? 900000 : binary ? 180000 : 20000)
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const reasons = {401:"Проверьте API-ключ.",402:"Недостаточно кредитов OpenRouter.",403:"Для этого ключа доступ ограничен.",429:"OpenRouter просит немного подождать."};
      const e = uiError(()=>[t(reasons[response.status]) || t("Ошибка OpenRouter ") + response.status, data.error?.message].filter(Boolean).join(" "));
      e.status = response.status;
      throw e;
    }
    return binary ? response.blob() : response.json();
  }
  function outputTokens(size, quality) {
    const [w,h] = size.split("x").map(Number);
    const long = {low:16,medium:24,high:48,xhigh:64,max:96}[quality];
    const scaled = long * Math.min(w,h) / Math.max(w,h);
    const floor = Math.floor(scaled);
    const short = scaled - floor === 0.5 ? floor + floor % 2 : Math.round(scaled);
    const baseTokens = Math.ceil(long * short * (2000000 + w*h) / 4000000);
    return Math.round(baseTokens * ({low:4.2, medium:3.3}[quality] || 1));
  }
  function asDataURL(file) {
    return new Promise((resolve,reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(uiError(()=>t("Не удалось прочитать файл.")));
      r.readAsDataURL(file);
    });
  }
  const maxActiveUploads = 2;
  const uploads = new WeakMap(), waitingUploads = [];
  let activeUploads = 0;

  async function uploadFile(ref) {
    const form = new FormData();
    // TempFile can recode Unicode multipart filenames. Send an ASCII name on the wire.
    const extension = ref.file.name.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase() || "";
    const uploadName = "reference" + extension;
    form.append("files",ref.file,uploadName);
    form.append("expiryHours","6");
    let response;
    try {
      response = await fetch("https://tempfile.org/api/upload/local", {
        method:"POST",body:form,credentials:"omit",signal:AbortSignal.timeout(300000)
      });
    } catch {
      throw uiError(() => t("Не удалось загрузить файл в TempFile — ") + ref.file.name);
    }
    if (response.status === 413) {
      throw uiError(() => t("TempFile отклонил файл из-за размера — ") + ref.file.name + " (HTTP 413).");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      throw uiError(() => t("Не удалось загрузить файл в TempFile — ") + ref.file.name + " (" + (data.error || "HTTP " + response.status) + ").");
    }
    const file = data.files?.[0];
    if (!Array.isArray(data.files) || data.files.length !== 1 || file?.name !== uploadName ||
        Number(file.size) !== ref.file.size || typeof file.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(file.id)) {
      throw uiError(() => t("TempFile не подтвердил файл ") + ref.file.name);
    }
    ref.url = "https://tempfile.org/" + file.id + "/download";
    ref.expiry = Number(file.expiryTime) || Date.now() + 6*3600000;
  }

  async function uploadWithSlot(ref) {
    if (activeUploads < maxActiveUploads) activeUploads++;
    else await new Promise(resolve => waitingUploads.push(resolve));
    try {
      await uploadFile(ref);
    } finally {
      const next = waitingUploads.shift();
      if (next) next(); // Hand the occupied slot directly to the next file.
      else activeUploads--;
    }
  }

  async function upload(refs, onProgress) {
    const needed = refs.filter(ref => !ref.url || ref.expiry < Date.now() + 600000);
    let completed = refs.length - needed.length;
    onProgress?.(completed, refs.length);
    const results = await Promise.allSettled(needed.map(async ref => {
      if (!uploads.has(ref)) {
        const task = uploadWithSlot(ref).finally(() => uploads.delete(ref));
        uploads.set(ref, task);
      }
      await uploads.get(ref);
      completed++;
      onProgress?.(completed, refs.length);
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  async function inputs(refs, mode, onProgress) {
    if (mode === "video") await upload(refs, onProgress);
    return Promise.all(refs.map(async ref => {
      const type = ref.kind + "_url";
      return {type, [type]: {url: mode === "video" ? ref.url : await asDataURL(ref.file)}};
    }));
  }
  async function poll(id,key,progress) {
    const path = "/videos/" + encodeURIComponent(id);
    const deadline = Date.now() + 25*60000;
    let failures = 0;
    while (Date.now() < deadline) {
      let job;
      try { job = await request(path,key); failures = 0; }
      catch(e) {
        if ((e.status && e.status < 500 && e.status !== 429) || ++failures > 4) throw e;
        await pause(failures * 3000); continue;
      }
      if (job.status === "completed") return job;
      if (["failed","cancelled","canceled","expired"].includes(job.status)) {
        const e = uiError(()=>t("Видео не готово (")+job.status+"). "+(job.error?.message || job.error || ""));
        e.terminal = true; throw e;
      }
      progress(job.status === "pending" || job.status === "queued" ? "Видео в очереди OpenRouter…" : "Идёт генерация видео…");
      await pause(6000);
    }
    throw uiError(()=>t("Задача ещё выполняется. Можно проверить её готовность позже."));
  }
  return {request, outputTokens, inputs, poll, upload};
})();

const Library = (() => {
  let database;
  function db() {
    if (!database) database = new Promise((resolve,reject) => {
      const req = indexedDB.open("kadr-studio",1);
      req.onupgradeneeded = () => {req.result.createObjectStore("records",{keyPath:"id"});req.result.createObjectStore("media");};
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {database=null;reject(req.error);};
    });
    return database;
  }
  async function changeRecord(id,change) {
    const database=await db();
    return new Promise((resolve,reject)=>{
      const tx=database.transaction(["media","records"],"readwrite");
      const records=tx.objectStore("records"),media=tx.objectStore("media");
      const read=records.get(id);let result;
      read.onsuccess=()=>{result=change(read.result,records,media);};
      tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(tx.error);
    });
  }
  function save(item,blob){
    return changeRecord(item.id,(previous,records,media)=>{
      if(previous?.deleted){
        records.put({...previous,cost:item.cost});
        return false;
      }
      media.put(blob,item.id);records.put(item);return true;
    });
  }
  function remove(item,ready){
    return changeRecord(item.id,(previous,records,media)=>{
      // Keep only the ID and billing information so late results cannot restore a deleted file.
      const marker={id:item.id,deleted:true};
      if(previous && Object.hasOwn(previous,"cost"))marker.cost=previous.cost;
      else if(ready)marker.cost=item.cost;
      records.put(marker);media.delete(item.id);return marker;
    });
  }
  async function read(store,id) {
    const database = await db();
    return new Promise((resolve,reject) => {
      const s = database.transaction(store).objectStore(store);
      const req = id === undefined ? s.getAll() : s.get(id);
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
  }
  return {save,remove,records:()=>read("records"),media:id=>read("media",id)};
})();
