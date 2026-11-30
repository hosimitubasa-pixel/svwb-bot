/*
 * 影之诗2（安卓版）il2cpp 结构探针 —— 只读，绝不修改游戏数据。
 *
 * 修正的三处致命问题：
 *   1) 必须先 il2cpp_thread_attach(domain)：Frida 跑在 frida-agent 自己的线程上，
 *      直接调 il2cpp API 会崩。
 *   2) il2cpp_domain_get_assemblies 的 size 出参是 size_t，x86_64 上 8 字节，不是 4。
 *   3) il2cpp_image_get_name / il2cpp_class_get_name 返回 const char*，不是 Il2CppString，
 *      必须 readUtf8String()，用 readPointer 再读字符串会错。
 *
 * 用法（游戏运行中）：
 *   frida -U -n com.netease.yzs.hd -l tools/sv2/probe-il2cpp.js -q
 */

'use strict';

const PTR = Process.pointerSize;

let mod = null;
let fn = {};

function findLib() {
    return Process.findModuleByName('libil2cpp.so') || null;
}

function resolve(name) {
    if (!mod) return null;
    return mod.findExportByName(name);
}

function api(name, retType, argTypes) {
    const p = resolve(name);
    if (!p) return null;
    try {
        return new NativeFunction(p, retType, argTypes);
    } catch (e) {
        console.log('[!] NativeFunction 构造失败 ' + name + ': ' + e);
        return null;
    }
}

function readCStr(ptr) {
    if (!ptr || ptr.isNull()) return null;
    try {
        return ptr.readUtf8String();
    } catch (e) {
        return null;
    }
}

function main() {
    console.log('[*] pid=' + Process.id + ' arch=' + Process.arch + ' ptrSize=' + PTR);

    mod = findLib();
    if (!mod) {
        console.log('[!] 找不到 libil2cpp.so');
        return;
    }
    console.log('[*] libil2cpp.so base=' + mod.base + ' size=' + (mod.size / 1024 / 1024).toFixed(2) + ' MB');

    fn.domainGet = api('il2cpp_domain_get', 'pointer', []);
    fn.threadAttach = api('il2cpp_thread_attach', 'pointer', ['pointer']);
    fn.domainAssemblies = api('il2cpp_domain_get_assemblies', 'pointer', ['pointer', 'pointer']);
    fn.assemblyGetImage = api('il2cpp_assembly_get_image', 'pointer', ['pointer']);
    fn.imageGetName = api('il2cpp_image_get_name', 'pointer', ['pointer']);
    fn.imageGetClassCount = api('il2cpp_image_get_class_count', 'uint32', ['pointer']);
    fn.imageGetClass = api('il2cpp_image_get_class', 'pointer', ['pointer', 'uint32']);
    fn.classGetName = api('il2cpp_class_get_name', 'pointer', ['pointer']);
    fn.classGetNamespace = api('il2cpp_class_get_namespace', 'pointer', ['pointer']);
    fn.classGetParent = api('il2cpp_class_get_parent', 'pointer', ['pointer']);
    fn.classGetFields = api('il2cpp_class_get_fields', 'pointer', ['pointer', 'pointer']);
    fn.fieldGetName = api('il2cpp_field_get_name', 'pointer', ['pointer']);
    fn.fieldGetOffset = api('il2cpp_field_get_offset', 'size_t', ['pointer']);
    fn.classFromName = api('il2cpp_class_from_name', 'pointer', ['pointer', 'pointer', 'pointer']);

    const missing = Object.entries(fn).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) {
        console.log('[!] 缺失 API: ' + missing.join(', '));
    }

    if (!fn.domainGet || !fn.domainAssemblies) {
        console.log('[!] 缺少 domain API，无法继续');
        return;
    }

    // 1) 必须把当前线程挂进 il2cpp
    const domain = fn.domainGet();
    console.log('[*] domain = ' + domain);
    if (fn.threadAttach) {
        try {
            const th = fn.threadAttach(domain);
            console.log('[*] thread_attach OK -> ' + th);
        } catch (e) {
            console.log('[!] thread_attach 失败: ' + e);
        }
    } else {
        console.log('[!] 无 thread_attach，后续调用可能崩溃');
    }

    // 2) 枚举程序集
    const sizePtr = Memory.alloc(PTR);
    sizePtr.writeUInt(0);
    let assemblies = [];
    try {
        const arr = fn.domainAssemblies(domain, sizePtr);
        const count = sizePtr.readULong().toNumber();
        console.log('[*] 程序集数量 = ' + count);
        for (let i = 0; i < count; i++) {
            const asm = arr.add(i * PTR).readPointer();
            let name = null;
            try {
                const img = fn.assemblyGetImage ? fn.assemblyGetImage(asm) : null;
                name = img && fn.imageGetName ? readCStr(fn.imageGetName(img)) : null;
            } catch (e) { /* ignore */ }
            assemblies.push({ idx: i, asm: asm, image: null, name: name || ('#' + i) });
        }
    } catch (e) {
        console.log('[!] 枚举程序集失败: ' + e);
        return;
    }

    console.log('\n=== 已加载程序集（共 ' + assemblies.length + '） ===');
    for (const a of assemblies) {
        let cls = '';
        try {
            const img = fn.assemblyGetImage(a.asm);
            if (img && fn.imageGetClassCount) {
                cls = ' classes=' + fn.imageGetClassCount(img);
            }
        } catch (e) { /* ignore */ }
        console.log('  [' + a.idx + '] ' + a.name + cls);
    }

    // 3) 关注与战斗/热更相关的程序集
    const hot = assemblies.filter(a =>
        /warchess|battle|sv2|presentation|model|application|view|hotfix/i.test(a.name));
    console.log('\n=== 疑似游戏逻辑程序集 ===');
    if (!hot.length) {
        console.log('  (无 —— 可能还在登录/下载阶段，热更尚未加载)');
    }
    for (const a of hot) {
        let count = 0;
        try {
            const img = fn.assemblyGetImage(a.asm);
            count = fn.imageGetClassCount ? fn.imageGetClassCount(img) : 0;
        } catch (e) { /* ignore */ }
        console.log('  ' + a.name + '  classes=' + count);
    }

    // 4) 在 warchess 程序集里找战斗状态类
    if (hot.length && fn.imageGetClass && fn.classGetName) {
        const war = hot.find(a => /warchess/i.test(a.name)) || hot[0];
        console.log('\n=== ' + war.name + ' 中与 Battle/Scene/Model 相关的类 ===');
        let shown = 0;
        try {
            const img = fn.assemblyGetImage(war.asm);
            const n = fn.imageGetClassCount(img);
            for (let i = 0; i < n; i++) {
                const k = fn.imageGetClass(img, i);
                if (!k || k.isNull()) continue;
                const cn = readCStr(fn.classGetName(k));
                if (!cn) continue;
                if (!/battle|scene|player|field|minion|hand|deck|turn|phase/i.test(cn)) continue;
                const ns = fn.classGetNamespace ? readCStr(fn.classGetNamespace(k)) : null;
                console.log('  ' + (ns ? ns + '.' : '') + cn);
                if (++shown >= 40) { console.log('  ... (截断)'); break; }
            }
        } catch (e) {
            console.log('[!] 枚举类失败: ' + e);
        }
        if (!shown) console.log('  (无匹配)');
    }

    console.log('\n[*] 探针结束（全程只读）');
}

setImmediate(main);
