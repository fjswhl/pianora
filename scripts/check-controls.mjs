// Check authored JSX before typechecking so a native popup cannot bypass the design system.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const files = ts.sys.readDirectory('src', ['.tsx', '.jsx'], ['src/vendor']);
for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function report(node, message) {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    console.error(file + ':' + (line + 1) + ' ' + message);
    process.exitCode = 1;
  }
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(source);
      const attrs = new Map(node.attributes.properties.filter(ts.isJsxAttribute)
        .map(attr => [attr.name.getText(source), attr.initializer?.text]));
      const hiddenFile = attrs.get('type') === 'file' && (attrs.has('hidden') ||
        /(?:^|\s)(?:hidden|sr-only)(?:\s|$)/.test(attrs.get('className') || ''));
      if (['select', 'option', 'optgroup', 'datalist'].includes(tag)) report(node, 'Use ui/select.');
      if (tag === 'input' && !hiddenFile && !['src/components/ui/input.tsx', 'src/components/ui/slider.tsx'].includes(file))
        report(node, 'Use the shared Input, Checkbox or Slider.');
      if (tag === 'textarea' && file !== 'src/components/ui/textarea.tsx') report(node, 'Use ui/textarea.');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
