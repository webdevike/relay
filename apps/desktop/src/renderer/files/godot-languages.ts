// Godot's text formats as Monaco languages: GDScript, Godot shaders and the ini-style resource,
// scene and project files. Monaco ships none of them. Tokens use names the vs / vs-dark base
// themes already color, so the eva themes need no extra rules.
import * as monaco from 'monaco-editor'

type Lang = monaco.languages.IMonarchLanguage

const BRACKETS: monaco.languages.CharacterPair[] = [
  ['{', '}'],
  ['[', ']'],
  ['(', ')'],
]

const GDSCRIPT: Lang = {
  defaultToken: '',
  tokenPostfix: '.gdscript',
  keywords: [
    'and',
    'as',
    'assert',
    'await',
    'break',
    'breakpoint',
    'class',
    'class_name',
    'const',
    'continue',
    'elif',
    'else',
    'enum',
    'extends',
    'for',
    'func',
    'if',
    'in',
    'is',
    'match',
    'not',
    'or',
    'pass',
    'preload',
    'return',
    'self',
    'signal',
    'static',
    'super',
    'var',
    'void',
    'when',
    'while',
    'yield',
    'true',
    'false',
    'null',
    'PI',
    'TAU',
    'INF',
    'NAN',
  ],
  builtinTypes: [
    'bool',
    'int',
    'float',
    'String',
    'StringName',
    'NodePath',
    'Vector2',
    'Vector2i',
    'Vector3',
    'Vector3i',
    'Vector4',
    'Vector4i',
    'Rect2',
    'Rect2i',
    'Transform2D',
    'Transform3D',
    'Plane',
    'Quaternion',
    'AABB',
    'Basis',
    'Projection',
    'Color',
    'RID',
    'Object',
    'Callable',
    'Signal',
    'Dictionary',
    'Array',
    'Variant',
    'PackedByteArray',
    'PackedInt32Array',
    'PackedInt64Array',
    'PackedFloat32Array',
    'PackedFloat64Array',
    'PackedStringArray',
    'PackedVector2Array',
    'PackedVector3Array',
    'PackedVector4Array',
    'PackedColorArray',
  ],
  tokenizer: {
    root: [
      [/##.*$/, 'comment.doc'],
      [/#.*$/, 'comment'],
      [/@[A-Za-z_]\w*/, 'annotation'],
      // `$Path/To`, `$"Quoted path"` and `%Unique` node lookups (`a % b` stays modulo).
      [/\$"(?:[^"\\]|\\.)*"/, 'variable.predefined'],
      [/\$[\w/]+/, 'variable.predefined'],
      [/%[A-Za-z_]\w*/, 'variable.predefined'],
      // StringName `&"..."`, NodePath `^"..."` and raw `r"..."` prefixes.
      [/[&^r]?"""/, 'string', '@tripleDouble'],
      [/[&^r]?'''/, 'string', '@tripleSingle'],
      [/[&^r]?"/, 'string', '@double'],
      [/[&^r]?'/, 'string', '@single'],
      [/0[xX][0-9a-fA-F_]+/, 'number.hex'],
      [/0[bB][01_]+/, 'number'],
      [/(\d[\d_]*)?\.\d[\d_]*([eE][+-]?\d+)?|\d[\d_]*(\.[\d_]*)?([eE][+-]?\d+)?/, 'number'],
      [
        /[A-Z][A-Z0-9_]+\b/,
        { cases: { '@keywords': 'keyword', '@builtinTypes': 'type', '@default': 'constant' } },
      ],
      [
        /[A-Za-z_]\w*/,
        {
          cases: {
            '@keywords': 'keyword',
            '@builtinTypes': 'type',
            '[A-Z].*': 'type',
            '@default': 'identifier',
          },
        },
      ],
      [/[{}()[\]]/, '@brackets'],
      [/->|:=|[-+*/%=<>!&|^~.,:;]+/, 'delimiter'],
      [/\s+/, ''],
    ],
    double: [
      [/[^"\\]+/, 'string'],
      [/\\./, 'string.escape'],
      [/"/, 'string', '@pop'],
    ],
    single: [
      [/[^'\\]+/, 'string'],
      [/\\./, 'string.escape'],
      [/'/, 'string', '@pop'],
    ],
    tripleDouble: [
      [/"""/, 'string', '@pop'],
      [/\\./, 'string.escape'],
      [/[^"\\]+|"/, 'string'],
    ],
    tripleSingle: [
      [/'''/, 'string', '@pop'],
      [/\\./, 'string.escape'],
      [/[^'\\]+|'/, 'string'],
    ],
  },
}

const GDSHADER: Lang = {
  defaultToken: '',
  tokenPostfix: '.gdshader',
  keywords: [
    'shader_type',
    'render_mode',
    'stencil_mode',
    'uniform',
    'varying',
    'const',
    'instance',
    'global',
    'group_uniforms',
    'struct',
    'in',
    'out',
    'inout',
    'if',
    'else',
    'for',
    'while',
    'do',
    'switch',
    'case',
    'default',
    'break',
    'continue',
    'return',
    'discard',
    'precision',
    'lowp',
    'mediump',
    'highp',
    'flat',
    'smooth',
    'true',
    'false',
    'spatial',
    'canvas_item',
    'particles',
    'sky',
    'fog',
  ],
  types: [
    'void',
    'bool',
    'bvec2',
    'bvec3',
    'bvec4',
    'int',
    'ivec2',
    'ivec3',
    'ivec4',
    'uint',
    'uvec2',
    'uvec3',
    'uvec4',
    'float',
    'vec2',
    'vec3',
    'vec4',
    'mat2',
    'mat3',
    'mat4',
    'sampler2D',
    'isampler2D',
    'usampler2D',
    'sampler2DArray',
    'isampler2DArray',
    'usampler2DArray',
    'sampler3D',
    'isampler3D',
    'usampler3D',
    'samplerCube',
    'samplerCubeArray',
    'samplerExternalOES',
  ],
  tokenizer: {
    root: [
      [/\/\/.*$/, 'comment'],
      [/\/\*/, 'comment', '@comment'],
      [/^\s*#\s*\w+/, 'keyword'],
      [/"/, 'string', '@string'],
      [/0[xX][0-9a-fA-F]+[uU]?/, 'number.hex'],
      [/(\d+)?\.\d+([eE][+-]?\d+)?[fF]?|\d+(\.\d*)?([eE][+-]?\d+)?[fFuU]?/, 'number'],
      // Uniform hints after `:`: hint_range, source_color, filter_*, repeat_*, instance_index.
      [/\b(hint_\w+|source_color|filter_\w+|repeat_\w+|instance_index)\b/, 'annotation'],
      [/[A-Z][A-Z0-9_]+\b/, 'variable.predefined'],
      [
        /[A-Za-z_]\w*/,
        { cases: { '@keywords': 'keyword', '@types': 'type', '@default': 'identifier' } },
      ],
      [/[{}()[\]]/, '@brackets'],
      [/[-+*/%=<>!&|^~?:.,;]+/, 'delimiter'],
      [/\s+/, ''],
    ],
    comment: [
      [/\*\//, 'comment', '@pop'],
      [/[^*]+|\*/, 'comment'],
    ],
    string: [
      [/[^"\\]+/, 'string'],
      [/\\./, 'string.escape'],
      [/"/, 'string', '@pop'],
    ],
  },
}

// .tscn / .tres / project.godot / .import / .cfg: `[section key=value]` headers, `key = value`
// lines whose values are Godot variants (constructors, strings, numbers, arrays, dictionaries).
const GODOT_RESOURCE: Lang = {
  defaultToken: '',
  tokenPostfix: '.godot-resource',
  tokenizer: {
    root: [
      [/;.*$/, 'comment'],
      [/^\s*\[/, 'metatag', '@section'],
      [/^\s*[^\s=[;][^=]*?(?=\s*=)/, 'key'],
      { include: '@value' },
    ],
    section: [
      [/\]/, 'metatag', '@pop'],
      [/[A-Za-z_][\w/]*(?=\s*=)/, 'attribute.name'],
      [/[A-Za-z_][\w/.-]*/, 'tag'],
      { include: '@value' },
    ],
    value: [
      [/[&^]?"/, 'string', '@string'],
      [/\b(true|false|null|nan|inf|inf_neg)\b/, 'keyword'],
      [/[A-Z]\w*(?=\s*\()/, 'type'],
      [/-?(\d+)?\.\d+([eE][+-]?\d+)?|-?\d+(\.\d*)?([eE][+-]?\d+)?/, 'number'],
      [/[{}()[\]]/, '@brackets'],
      [/[=:,]/, 'delimiter'],
      [/\s+/, ''],
    ],
    // Resource strings (an embedded shader's code) may span lines.
    string: [
      [/[^"\\]+/, 'string'],
      [/\\./, 'string.escape'],
      [/"/, 'string', '@pop'],
    ],
  },
}

const AUTO_CLOSE: monaco.languages.IAutoClosingPairConditional[] = [
  { open: '{', close: '}' },
  { open: '[', close: ']' },
  { open: '(', close: ')' },
  { open: '"', close: '"', notIn: ['string'] },
  { open: "'", close: "'", notIn: ['string', 'comment'] },
]

/** Registers GDScript, Godot shader and Godot resource languages with their tokenizers. */
export function registerGodotLanguages(): void {
  monaco.languages.register({ id: 'gdscript', extensions: ['.gd'], aliases: ['GDScript'] })
  monaco.languages.setMonarchTokensProvider('gdscript', GDSCRIPT)
  monaco.languages.setLanguageConfiguration('gdscript', {
    comments: { lineComment: '#' },
    brackets: BRACKETS,
    autoClosingPairs: AUTO_CLOSE,
    surroundingPairs: AUTO_CLOSE,
    folding: { offSide: true, markers: { start: /^\s*#\s*region\b/, end: /^\s*#\s*endregion\b/ } },
    onEnterRules: [
      {
        beforeText: /:\s*(#.*)?$/,
        action: { indentAction: monaco.languages.IndentAction.Indent },
      },
    ],
  })

  monaco.languages.register({
    id: 'gdshader',
    extensions: ['.gdshader', '.gdshaderinc'],
    aliases: ['Godot Shader'],
  })
  monaco.languages.setMonarchTokensProvider('gdshader', GDSHADER)
  monaco.languages.setLanguageConfiguration('gdshader', {
    comments: { lineComment: '//', blockComment: ['/*', '*/'] },
    brackets: BRACKETS,
    autoClosingPairs: AUTO_CLOSE,
    surroundingPairs: AUTO_CLOSE,
  })

  monaco.languages.register({
    id: 'godot-resource',
    extensions: ['.tscn', '.tres', '.godot', '.import', '.cfg'],
    aliases: ['Godot Resource'],
  })
  monaco.languages.setMonarchTokensProvider('godot-resource', GODOT_RESOURCE)
  monaco.languages.setLanguageConfiguration('godot-resource', {
    comments: { lineComment: ';' },
    brackets: BRACKETS,
    autoClosingPairs: AUTO_CLOSE,
    surroundingPairs: AUTO_CLOSE,
  })
}
