// Require JSDoc on declarations that form a package's public surface.
//
// TypeScript declarations are generated from the TS sources, so documenting the
// source declarations is also what gives consumers hover documentation in the
// generated `.d.mts` entries. Rust has the equivalent compiler check through
// `#![deny(missing_docs)]` in library crates.

function hasJsDoc(sourceCode, node) {
  const comments = sourceCode.getCommentsBefore(node) ?? []
  return comments.some(comment => comment.type === 'Block' && comment.value.startsWith('*'))
}

function requireDoc(context, node, description) {
  if (hasJsDoc(context.sourceCode, node)) return
  context.report({node, messageId: 'missing', data: {description}})
}

function isDocumentedMember(member) {
  if (member.type === 'MethodDefinition' && member.kind === 'constructor') return member.value?.params?.length !== 0
  if (member.type === 'PropertyDefinition' || member.type === 'MethodDefinition') {
    const key = member.key
    if (!key) return false
    if (key.type === 'PrivateIdentifier') return false
    const name = String(key.value ?? key.name ?? '')
    return !name.startsWith('_')
  }
  return false
}

function checkClass(context, node) {
  if (node.id) requireDoc(context, node, 'class')
  for (const member of node.body.body) {
    if (isDocumentedMember(member)) requireDoc(context, member, member.type === 'MethodDefinition' ? 'class method' : 'class field')
  }
}

const declarationHandlers = {
  ClassDeclaration: (context, statement, declaration) => checkClass(context, declaration),
  ClassExpression: (context, statement, declaration) => checkClass(context, declaration),
  FunctionDeclaration: (context, statement, declaration) => declaration.id && requireDoc(context, statement, 'function'),
  TSDeclareFunction: (context, statement, declaration) => declaration.id && requireDoc(context, statement, 'function'),
  TSInterfaceDeclaration: (context, statement) => requireDoc(context, statement, 'interface'),
  TSTypeAliasDeclaration: (context, statement) => requireDoc(context, statement, 'type alias')
}

const requirePublicJsDoc = {
  meta: {
    type: 'problem',
    docs: {description: 'Require JSDoc on public declarations and class members'},
    schema: [],
    messages: {missing: 'Public {{description}} must have a JSDoc comment.'}
  },
  create(context) {
    const visit = statement => {
      if (statement.type === 'ImportDeclaration' || statement.type === 'ExportAllDeclaration') return
      let declaration = statement
      if (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') {
        if (!statement.declaration) return
        declaration = statement.declaration
        requireDoc(context, statement, 'export')
      }
      const handler = declarationHandlers[declaration.type]
      if (handler) handler(context, statement, declaration)
    }
    return {Program: node => node.body.forEach(visit)}
  }
}

export default {rules: {'require-public-jsdoc': requirePublicJsDoc}}
