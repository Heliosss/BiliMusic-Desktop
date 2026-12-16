import js from '@eslint/js'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import noUnsanitized from 'eslint-plugin-no-unsanitized'
import promise from 'eslint-plugin-promise'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import security from 'eslint-plugin-security'
import sonarjs from 'eslint-plugin-sonarjs'
import publicJsdoc from './scripts/eslint-plugin-public-jsdoc.mjs'
import globals from 'globals'
import tseslint from 'typescript-eslint'

// Formatting is owned by oxfmt (`.oxfmtrc.json`), so no stylistic rules are
// enabled here. Everything else follows the plugins' recommended presets;
// type-aware rules run only on `src/**` because that is all `tsconfig.json`
// includes, and the Node scripts/tests use the non-type-aware preset.

const scoped = (configs, files) => configs.map(config => ({...config, files}))

export default tseslint.config(
  {
    ignores: [
      '.agents/**',
      '.claude/**',
      // Local worktrees hold full checkouts of their own.
      '.worktree/**',
      '**/artifacts/**',
      '**/dist/**',
      '**/dist-large-screen/**',
      // The SDK runtime files are tsc output committed for the Rust worker.
      'packages/plugin-sdk/sdk.mjs',
      'packages/plugin-sdk/contract.mjs',
      'packages/plugin-sdk/theme.mjs',
      'packages/plugin-sdk/materials.mjs',
      'packages/plugin-sdk/material-render.mjs',
      // @bilimusic/plugin-platform generated runtime and declaration outputs.
      'packages/plugin-platform/platform.js',
      'packages/plugin-platform/*.d.mts',
      'packages/plugin-platform/src/generated/**',
      'packages/plugin-sdk/view.mjs',
      'packages/plugin-sdk/webview.mjs',
      '**/node_modules/**',
      'native/**',
      'platforms/**',
      'src-tauri/**'
    ]
  },
  {
    // An unused disable comment means the rule was renamed, moved, or stopped
    // firing; fail instead of keeping a misleading annotation forever.
    linterOptions: {reportUnusedDisableDirectives: 'error'}
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...scoped(tseslint.configs.recommendedTypeChecked, ['src/**/*.{ts,tsx}']),
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      globals: {...globals.browser, ...globals.es2024},
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    plugins: {
      'jsx-a11y': jsxA11y,
      'no-unsanitized': noUnsanitized,
      promise,
      react,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
      security,
      sonarjs
    },
    settings: {react: {version: 'detect'}},
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      ...promise.configs['flat/recommended'].rules,
      ...react.configs.flat.recommended.rules,
      ...react.configs.flat['jsx-runtime'].rules,
      ...reactHooks.configs.flat.recommended.rules,
      ...reactRefresh.configs.vite.rules,
      ...security.configs.recommended.rules,
      ...noUnsanitized.configs.recommended.rules,
      // Object injection and timing-attack heuristics flag ordinary map and
      // string comparisons all over the renderer; the rules are too coarse to
      // separate an attack from a lookup and would train people to ignore the
      // report.
      'security/detect-object-injection': 'off',
      'security/detect-possible-timing-attacks': 'off',
      // Evaluated code in the renderer is never legitimate; the test harness
      // opts out explicitly below.
      'security/detect-eval-with-expression': 'error',
      ...sonarjs.configs.recommended.rules,
      // The React Compiler rules assume the code is compiled with React
      // Compiler; this project is not. Rules that can be kept clean today are
      // errors; the remaining patterns (keep-alive refs, external stores) stay
      // visible as warnings until that migration is planned.
      // Setters are declared before the callbacks that use them, shared refs
      // end in Ref, and the queue's cross-mount memory keeps an explicit
      // disable, so immutability now fails.
      'react-hooks/immutability': 'error',
      'react-hooks/incompatible-library': 'warn',
      // Manual memoization now declares the state setters the compiler infers,
      // so it can be enforced.
      'react-hooks/preserve-manual-memoization': 'error',
      // Clock reads now live in effects, timers, or event handlers; one
      // map-built handler keeps an explicit disable.
      'react-hooks/purity': 'error',
      'react-hooks/refs': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/static-components': 'warn',
      'react-hooks/use-memo': 'error',
      // Dialogs intentionally focus their first field when they open. Those
      // sites carry explicit disables, and the chapter list takes a renamed
      // `focusCurrent` prop, so new autofocus usage fails.
      'jsx-a11y/no-autofocus': 'error',
      // Structural maintainability rules are reported, not enforced: rewriting
      // these call sites has to preserve behavior and is tracked separately.
      'sonarjs/cognitive-complexity': 'warn',
      'sonarjs/no-nested-conditional': 'warn'
    }
  },
  {
    // Public package sources are globals or exports; their JSDoc is emitted into
    // the generated `.d.mts` entries, so require it at the source.
    files: ['packages/plugin-platform/src/**/*.{ts,mts}'],
    plugins: {'public-jsdoc': publicJsdoc},
    rules: {'public-jsdoc/require-public-jsdoc': 'error'}
  },
  {
    // Tests, scripts, the website build and the shared sync package all run
    // under Node; the browser globals cover service workers in `public/`.
    files: ['**/*.{js,mjs,cjs,ts,mts}'],
    ignores: ['src/**'],
    languageOptions: {
      globals: {...globals.browser, ...globals.node, ...globals.es2024}
    },
    plugins: {promise, security, sonarjs},
    rules: {
      ...promise.configs['flat/recommended'].rules,
      ...security.configs.recommended.rules,
      'security/detect-object-injection': 'off',
      'security/detect-possible-timing-attacks': 'off',
      // Build and test scripts launch tools and read fixture paths by design.
      'security/detect-child-process': 'off',
      'security/detect-non-literal-fs-filename': 'off',
      ...sonarjs.configs.recommended.rules
    }
  },
  {
    // Browser code outside the React bundle still needs the DOM-sink rules;
    // the dynamic `import()` in Node tests and build scripts does not.
    files: ['public/**/*.js', 'website/public/**/*.js'],
    plugins: {'no-unsanitized': noUnsanitized},
    rules: {...noUnsanitized.configs.recommended.rules}
  },
  {
    // The player tests inject these names on `globalThis` before evaluating
    // the bundled store; the bare references resolve at runtime but ESLint
    // cannot see the assignment.
    files: ['tests/**/*.mjs'],
    languageOptions: {
      globals: {
        aiFixture: 'writable',
        api: 'writable',
        autoTest: 'writable',
        epoch: 'writable',
        f: 'writable',
        fixture: 'writable',
        iosTest: 'writable',
        nativeTest: 'writable',
        testApi: 'writable',
        titleState: 'writable',
        writes: 'writable'
      }
    }
  },
  {
    // Integration tests evaluate the bundled store with `new Function` and run
    // throwaway HTTP/SQLite fixtures on 127.0.0.1; those are the harness, not
    // production code paths.
    files: ['tests/**/*.mjs', 'website/test/**/*.mjs', 'packages/plugin-platform/test/**/*.mjs'],
    rules: {
      'security/detect-eval-with-expression': 'off',
      'security/detect-non-literal-require': 'off',
      'sonarjs/code-eval': 'off',
      'sonarjs/no-clear-text-protocols': 'off',
      'sonarjs/sql-queries': 'off'
    }
  },
  {
    // Build and device scripts intentionally invoke `adb`, `gradle` and other
    // tools by name from PATH.
    files: ['scripts/**/*.mjs'],
    rules: {
      'sonarjs/no-os-command-from-path': 'off'
    }
  },
  {
    // Start the parameter-count baseline with the reusable packages and Node
    // scripts (ESLint default maximum of three). Existing call sites stay
    // visible in the warning budget; product `src` and tests can join once
    // this scope shrinks.
    files: ['scripts/**/*.{js,mjs,cjs}', 'packages/**/*.{js,mjs,cjs}'],
    rules: {'max-params': ['warn', {max: 3}]}
  },
  {
    files: ['packages/**/*.{ts,mts}'],
    rules: {'@typescript-eslint/max-params': ['warn', {max: 3}]}
  },
  {
    // Severity policy applied last so it also covers the non-src presets.
    // `promise/always-return` fires on side-effect `.then()` chains whose
    // value is unused; `@typescript-eslint/no-floating-promises` already
    // covers the actual risk of dropping a promise.
    files: ['**/*.{js,mjs,cjs,ts,mts,tsx}'],
    plugins: {promise, security, sonarjs},
    rules: {
      'promise/always-return': 'warn',
      // Nested chains hid conditional follow-up requests; those call sites now
      // use async/await, so new nesting fails.
      'promise/no-nesting': 'error',
      // Test fixtures build regexes from fixed local lists; each of those
      // sites carries an explicit disable, so a new dynamic pattern in
      // product code fails instead of joining a warning budget.
      'security/detect-non-literal-regexp': 'error',
      'sonarjs/cognitive-complexity': 'warn',
      'sonarjs/no-nested-conditional': 'warn',
      // The codebase marks intentionally unused parameters and destructured
      // bindings with a leading underscore.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          ignoreRestSiblings: true,
          varsIgnorePattern: '^_'
        }
      ]
    }
  },
  {
    // Fast refresh falls back to a full reload when a module exports both
    // components and values. That is a development-time trade-off, not a
    // runtime defect, so it stays visible without blocking.
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'react-refresh/only-export-components': ['warn', {allowConstantExport: true, allowCompoundComponents: true}]
    }
  },
  {
    // The SDK publishes semantic aliases (Handle, Revision, TrackRef, ...)
    // as part of its documented contract even though each resolves to string.
    // Replacing them with string would flatten the public declarations.
    files: ['packages/plugin-sdk/src/**/*.{ts,mts}'],
    rules: {'sonarjs/redundant-type-aliases': 'off'}
  },
  {
    // `timers.ts` contains only ambient declarations consumed by the generator.
    files: ['packages/plugin-platform/src/timers.ts'],
    rules: {'@typescript-eslint/no-unused-vars': 'off'}
  },
  {
    // The generator evaluates the sandbox runtime in a fresh VM context to
    // discover the global keys it installs; that is the check itself, not
    // dynamic application code.
    files: ['packages/plugin-platform/scripts/generate.mjs'],
    rules: {'sonarjs/code-eval': 'off'}
  }
)
