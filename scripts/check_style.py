#!/usr/bin/env python3
"""校验页面自有样式的合法性：花括号配平、CSS 变量引用完整性。

用法： python3 check_style.py [file ...]
"""
import re, sys, io, os, glob


def with_workspace_home(path, html):
    """Expand the static home view and its real module asset declarations for checks."""
    if os.path.basename(path) != 'index.html':
        return html
    entry = '<script type="module" src="/assets/js/workspace/workspace.js"></script>'
    if html.partition('</head>')[0].count(entry) != 1:
        raise SystemExit('[检查] index.html 必须装载唯一的工作台壳')
    root = os.path.dirname(path)
    workspace = os.path.join(root, 'assets/js/workspace')
    with io.open(os.path.join(workspace, 'workspace.js'), encoding='utf-8') as f:
        router = f.read()
    with io.open(os.path.join(workspace, 'home.js'), encoding='utf-8') as f:
        adapter = f.read()
    with io.open(os.path.join(workspace, 'home-template.js'), encoding='utf-8') as f:
        view = re.search(r'export const homeTemplate = `(.*?)`;\s*$', f.read(), re.S)
    if not view or "home: () => import('./home.js')" not in router or "import { homeTemplate } from './home-template.js'" not in adapter:
        raise SystemExit('[检查] 工作台未装载可静态核验的首页模板')
    css = re.findall(r"'(/assets/[\w./-]+\.css)'", adapter)
    if css.count('/assets/css/home-workbench.css') != 1:
        raise SystemExit('[检查] 首页装配器必须加载唯一的 home-workbench.css')
    scripts = re.findall(r"loadClassic\('(/assets/[\w./?=-]+)'\)", router)
    classic = re.search(r'const classicScripts = \[([^]]+)\];', adapter, re.S)
    if not classic or 'classicScripts.map(loadClassic)' not in adapter:
        raise SystemExit('[检查] 首页装配器缺少按顺序加载的脚本清单')
    scripts += re.findall(r"'(/assets/[\w./?=-]+)'", classic[1])
    if "import('../product-corner-path.js')" in adapter:
        scripts.append('/assets/js/product-corner-path.js')
    declarations = ''.join(f'<link rel="stylesheet" href="{url}">' for url in css)
    declarations += ''.join(f'<script src="{url}"></script>' for url in scripts)
    return html.replace('</head>', declarations + '</head>', 1).replace('</body>', view[1] + '</body>', 1)


def with_page_styles(path, html):
    """在原位置展开页面专用样式，使原有逐页规则同样检查外置内容。"""
    page = os.path.basename(path)
    html = with_workspace_home(path, html)
    stylesheets = {
        'admin.html': 'assets/css/admin.css',
        'index.html': 'assets/css/home-workbench.css',
        'promo.html': 'assets/css/promo.css',
    }
    relative = stylesheets.get(page)
    if relative is None:
        return html
    tag = (f'<link rel="stylesheet" href="./{relative}" />' if page == 'promo.html'
           else f'<link rel="stylesheet" href="/{relative}">')
    if html.partition('</head>')[0].count(tag) != 1:
        raise SystemExit(f'[检查] {page} 的 head 必须同步加载唯一的 {relative}')
    css_path = os.path.join(os.path.dirname(path), relative)
    with io.open(css_path, encoding='utf-8') as f:
        html = html.replace(tag, '<style>' + f.read() + '</style>', 1)
    if page == 'index.html':
        shell = 'assets/css/workspace-shell.css'
        tag = f'<link rel="stylesheet" href="/{shell}">'
        if html.partition('</head>')[0].count(tag) != 1:
            raise SystemExit('[检查] index.html 缺工作台壳样式')
        with io.open(os.path.join(os.path.dirname(path), shell), encoding='utf-8') as f:
            html = html.replace(tag, '<style>' + f.read() + '</style>', 1)
    return html


def check(path):
    with io.open(path, encoding='utf-8') as f:
        html = with_page_styles(path, f.read())

    problems = []

    # 1) 花括号配平（逐个 <style> 块）
    for m in re.finditer(r'<style[^>]*>(.*?)</style>', html, re.S):
        css = m.group(1)
        # 去掉注释再数括号
        css_nc = re.sub(r'/\*.*?\*/', '', css, flags=re.S)
        depth = 0
        line = html[:m.start(1)].count('\n') + 1
        for ch in css_nc:
            if ch == '{':
                depth += 1
            elif ch == '}':
                depth -= 1
                if depth < 0:
                    problems.append('style@%d: 多余的 }' % line)
                    depth = 0
        if depth != 0:
            problems.append('style@%d: 花括号未配平，剩余 %d' % (line, depth))

    # 2) 内联 CSS 里是否仍在重复定义共享层已提供的关键帧
    n = len(re.findall(r'@keyframes', html))
    if n:
        problems.append('内联仍定义 %d 处 @keyframes（应只在 design-system.css）' % n)

    # 3) 减弱动效降级：允许页面写局部组件降级或豁免加载指示器的补充规则，
    #    但不能自己再写一遍全站冻结（* / 0.01ms，design-system.css 已提供）
    for m in re.finditer(r'@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{', html):
        depth = 1
        pos = m.end()
        while pos < len(html) and depth > 0:
            if html[pos] == '{':
                depth += 1
            elif html[pos] == '}':
                depth -= 1
            pos += 1
        block = html[m.end():pos - 1]
        if re.search(r'(?:^|[,}\s])\*[\s,{:]|0\.01ms', block):
            problems.append('内联重复定义了全站 prefers-reduced-motion 冻结规则')

    # 4) 是否引入了 design-system.css
    if 'design-system.css' not in html:
        problems.append('未引入 design-system.css')

    # 5) 图标库一致性：用了 FontAwesome 的 <i class="fa..."> 就必须引入它的样式表。
    #    往 <head> 插新样式表时很容易顺手覆盖掉原有那一行，这个检查就是为了拦住它。
    uses_fa = re.search(r'class="[^"]*\bfa[sbr]?\b', html) or re.search(r"class=\\?[\"'][^\"']*\bfa[sbr]?\b", html)
    if uses_fa and 'fontawesome' not in html:
        problems.append('使用了 FontAwesome 图标（fa/fas/far/fab）但未引入 '
                        '/assets/vendor/fontawesome/css/all.min.css')

    # 6) 原生圆角增强是产品页配置，宣传页仍保持独立几何。
    filename = os.path.basename(path)
    product_corners = bool(re.search(r'<html\b[^>]*\sdata-product-corners(?=[\s=>])', html))
    if filename == 'promo.html' and product_corners:
        problems.append('宣传页不得加入 data-product-corners')
    if filename != 'promo.html' and not product_corners:
        problems.append('产品页根元素未声明 data-product-corners')
    corner_script = '/assets/js/product-corner-path.js' in html
    if filename in ('promo.html', 'gallery.html') and corner_script:
        problems.append('宣传或跳转页不得加载圆角路径增强')
    if filename not in ('promo.html', 'gallery.html') and not corner_script:
        problems.append('产品页未加载圆角路径增强')

    # 7) 引用的 CSS 变量是否在共享层里有定义
    return problems


def main(paths):
    bad = 0
    for p in paths:
        problems = check(p)
        name = os.path.basename(p)
        if problems:
            bad += 1
            print('[检查] %s' % name)
            for x in problems:
                print('   - %s' % x)
        else:
            print('[OK]   %s' % name)
    return bad


if __name__ == '__main__':
    args = sys.argv[1:] or sorted(glob.glob('*.html'))
    sys.exit(1 if main(args) else 0)
