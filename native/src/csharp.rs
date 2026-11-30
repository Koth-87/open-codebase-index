//! Declaration-oriented chunks are source slices; context never enters their coordinates.
use crate::CodeChunk;
use tree_sitter::{Node, Tree};

pub(super) fn chunks(tree: &Tree, source: &str, limit: usize) -> Vec<CodeChunk> {
    let mut lines = vec![0];
    lines.extend(source.match_indices('\n').map(|(i, _)| i + 1));
    let mut out = Writer {
        source,
        lines,
        limit: limit.max(4),
        chunks: Vec::new(),
    };
    let root = tree.root_node();
    if root.has_error() {
        // Recovery nodes may assign a valid-looking member to the wrong container.
        out.emit(root, 0, source.len(), "block", None, "", None);
    } else {
        out.scope(root, "");
    }
    out.chunks
}

#[cfg(test)]
mod tests {
    use crate::{parse_files_parallel, CodeChunk, FileInput};

    fn parse(source: &str, limit: Option<usize>) -> crate::ParsedFile {
        parse_files_parallel(
            vec![FileInput {
                path: "types.cs".into(),
                language: None,
                content: source.into(),
            }],
            30,
            None,
            false,
            false,
            limit,
            None,
        )
        .unwrap()
        .remove(0)
    }

    fn check_ranges(source: &str, chunks: &[CodeChunk], limit: usize) {
        let mut lines = vec![0];
        lines.extend(source.match_indices('\n').map(|(i, _)| i + 1));
        for chunk in chunks {
            let start = lines[chunk.start_line as usize - 1] + chunk.start_col as usize;
            let end = lines[chunk.end_line as usize - 1] + chunk.end_col as usize;
            assert_eq!(chunk.content, source[start..end]);
            assert!(0 < chunk.content.len() && chunk.content.len() <= limit);
        }
    }

    #[test]
    fn complete_declarations_and_nested_generic_owners() {
        let source = "namespace Lib.Api;\r\n[A] public partial class Outer<T> where T : class {\r\npartial class Inner<U> { [B] public int Number { get; set; } public Inner() {} int a, b; public static Inner<U> operator +(Inner<U> x, Inner<U> y) => x; delegate void D(int x); enum Mode { Red = 1, Blue } } }";
        let parsed = parse(source, Some(512));
        let cs = &parsed.chunks;
        check_ranges(source, cs, 512);
        let find = |name: &str| cs.iter().find(|c| c.name.as_deref() == Some(name)).unwrap();
        assert_eq!(
            find("Outer").content,
            "[A] public partial class Outer<T> where T : class {"
        );
        assert_eq!(
            find("Number").content,
            "[B] public int Number { get; set; }"
        );
        assert_eq!(
            find("Number").signature.as_deref(),
            Some("public int Number")
        );
        for n in ["Number", "a", "operator +", "D", "Mode"] {
            assert_eq!(
                find(n).parent_name.as_deref(),
                Some("Lib.Api.Outer<T>.Inner<U>")
            );
        }
        assert_eq!(
            find("Blue").parent_name.as_deref(),
            Some("Lib.Api.Outer<T>.Inner<U>.Mode")
        );
        assert!(
            cs.iter()
                .any(|c| c.chunk_type == "constructor_declaration"
                    && c.content == "public Inner() {}")
        );
        let legacy = parse(source, None);
        assert!(legacy
            .chunks
            .iter()
            .all(|c| c.parent_name.is_none() && c.signature.is_none()));
        let symbols = |p: &crate::ParsedFile| {
            p.symbols
                .iter()
                .map(|s| (s.name.clone(), s.start_line, s.end_line))
                .collect::<Vec<_>>()
        };
        assert!(!parsed.symbols.is_empty());
        assert_eq!(symbols(&parsed), symbols(&legacy));
    }

    #[test]
    fn bounded_single_line_member_keeps_context_and_exact_slices() {
        let method = format!(
            "string Run() {{ Log(); Log(); return \"{}\"; }}",
            "\u{1f642}".repeat(100)
        );
        let source = format!("namespace A {{ namespace B {{ class C {{ {method} }} }} }}");
        let parsed = parse(&source, Some(32));
        check_ranges(&source, &parsed.chunks, 32);
        let parts: Vec<_> = parsed
            .chunks
            .iter()
            .filter(|c| c.name.as_deref() == Some("Run"))
            .collect();
        assert!(parts.len() > 10);
        for (i, part) in parts.iter().enumerate() {
            assert_eq!(part.part_index, Some(i as u32 + 1));
            assert_eq!(part.part_count, Some(parts.len() as u32));
        }
        assert_eq!(parts[0].content, "string Run() { Log(); Log();");
        assert_eq!(
            parts.iter().map(|c| c.content.as_str()).collect::<String>(),
            method
        );
        assert!(parts
            .iter()
            .all(|c| c.parent_name.as_deref() == Some("A.B.C")
                && c.signature.as_deref() == Some("string Run()")));
    }

    #[test]
    fn bounded_fallback_for_top_level_and_errors() {
        for source in [
            "Console.WriteLine(42);",
            "class } } ??? \r\n\u{1f642}\u{1f642}",
        ] {
            let parsed = parse(source, Some(6));
            assert!(!parsed.chunks.is_empty());
            check_ranges(source, &parsed.chunks, 6);
            assert!(parsed
                .chunks
                .iter()
                .all(|c| c.chunk_type == "block" && c.signature.is_none()));
        }
    }
}

struct Writer<'a> {
    source: &'a str,
    lines: Vec<usize>,
    limit: usize,
    chunks: Vec<CodeChunk>,
}

fn named_child<'t>(n: Node<'t>, kind: &str) -> Option<Node<'t>> {
    let mut cursor = n.walk();
    let child = n.named_children(&mut cursor).find(|n| n.kind() == kind);
    child
}

fn bounded(s: &str, max: usize) -> &str {
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

impl<'a> Writer<'a> {
    fn text(&self, node: Node) -> &'a str {
        &self.source[node.byte_range()]
    }

    fn position(&self, offset: usize) -> (u32, u32) {
        let row = self.lines.partition_point(|&start| start <= offset) - 1;
        (row as u32 + 1, (offset - self.lines[row]) as u32)
    }

    fn name(&self, n: Node) -> Option<String> {
        let field = |key| n.child_by_field_name(key).map(|v| self.text(v));
        match n.kind() {
            "operator_declaration" => field("operator").map(|op| format!("operator {op}")),
            "conversion_operator_declaration" => field("type").map(|ty| format!("operator {ty}")),
            "indexer_declaration" => Some("this".into()),
            "destructor_declaration" => field("name").map(|s| format!("~{s}")),
            "field_declaration" | "event_field_declaration" => {
                let var = named_child(n, "variable_declaration")?;
                let decl = named_child(var, "variable_declarator")?;
                Some(self.text(decl.child_by_field_name("name")?).into())
            }
            _ => field("name").map(str::to_owned),
        }
    }

    fn scope(&mut self, list: Node, parent: &str) {
        let mut scope = parent.to_owned();
        for n in list.named_children(&mut list.walk()) {
            let kind = n.kind();
            let name = self.name(n);
            let body = n.child_by_field_name("body");
            let is_container = matches!(
                kind,
                "namespace_declaration"
                    | "class_declaration"
                    | "struct_declaration"
                    | "record_declaration"
                    | "interface_declaration"
                    | "enum_declaration"
            );
            let end = if is_container {
                body.and_then(|b| b.child(0))
                    .map_or(n.end_byte(), |brace| brace.end_byte())
            } else {
                n.end_byte()
            };
            let sig_end = body
                .or_else(|| n.child_by_field_name("accessors"))
                .or_else(|| n.child_by_field_name("value"))
                .map_or(end, |b| b.start_byte());
            let sig_start = n
                .children(&mut n.walk())
                .find(|c| c.kind() != "attribute_list")
                .map_or(n.start_byte(), |c| c.start_byte());
            let sig = name
                .as_ref()
                .and_then(|_| self.source.get(sig_start..sig_end))
                .map(|s| bounded(s.trim(), 512));
            let ty = if name.is_some() { kind } else { "block" };
            self.emit(n, n.start_byte(), end, ty, name.as_deref(), &scope, sig);
            if is_container || kind == "file_scoped_namespace_declaration" {
                let mut qualified = scope.clone();
                if !qualified.is_empty() {
                    qualified.push('.');
                }
                qualified.push_str(name.as_deref().unwrap_or_default());
                if let Some(params) = named_child(n, "type_parameter_list") {
                    qualified.push_str(self.text(params));
                }
                if kind == "file_scoped_namespace_declaration" {
                    scope = qualified;
                } else if let Some(body) = body {
                    self.scope(body, &qualified);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn emit(
        &mut self,
        node: Node,
        mut start: usize,
        end: usize,
        kind: &str,
        name: Option<&str>,
        parent: &str,
        signature: Option<&str>,
    ) {
        let mut cuts = Vec::new();
        let first = self.chunks.len();
        if end - start > self.limit {
            // Prefer complete statements/accessors over arbitrary line breaks.
            for child in node.named_children(&mut node.walk()) {
                if child.start_byte() >= end {
                    break;
                }
                if matches!(child.kind(), "block" | "accessor_list") {
                    cuts.extend(
                        child
                            .named_children(&mut child.walk())
                            .map(|c| c.end_byte()),
                    );
                }
                cuts.push(child.end_byte());
            }
        }
        while start < end {
            let mut next = end;
            if end - start > self.limit {
                let hard = start + bounded(&self.source[start..end], self.limit).len();
                let idx = cuts.partition_point(|&pos| pos <= hard);
                next = idx
                    .checked_sub(1)
                    .map(|i| cuts[i])
                    .filter(|&p| p > start)
                    .or_else(|| self.source[start..hard].rfind('\n').map(|i| start + i + 1))
                    .unwrap_or(hard);
            }
            let content = &self.source[start..next];
            if !content.trim().is_empty() {
                let (start_line, start_col) = self.position(start);
                let (end_line, end_col) = self.position(next);
                self.chunks.push(CodeChunk {
                    content: content.into(),
                    start_line,
                    start_col,
                    end_line,
                    end_col,
                    chunk_type: kind.into(),
                    name: name.map(str::to_owned),
                    part_index: None,
                    part_count: None,
                    parent_name: (!parent.is_empty()).then(|| parent.to_owned()),
                    signature: signature.map(str::to_owned),
                    language: "csharp".into(),
                });
            }
            start = next;
        }
        let parts = &mut self.chunks[first..];
        let count = parts.len() as u32;
        if name.is_some() && count > 1 {
            for (index, part) in parts.iter_mut().enumerate() {
                part.part_index = Some(index as u32 + 1);
                part.part_count = Some(count);
            }
        }
    }
}
