use super::*;
use crate::{XmlSubtreeMetrics, XmlSubtreePolicy};

struct Name {
    uri: Option<String>,
    local: String,
}

impl Name {
    fn parse(s: &str) -> Result<Self> {
        let (uri, local) = match s.strip_prefix('{') {
            Some(s) => {
                let (uri, local) = s
                    .split_once('}')
                    .ok_or_else(|| anyhow!("Unclosed selector namespace"))?;
                if uri.contains('{') {
                    return Err(anyhow!("Invalid selector namespace"));
                }
                (Some(uri.to_owned()), local)
            }
            None => (None, s),
        };
        if s.len() > 2048
            || local.len() > MAX_ELEMENT_NAME_BYTES
            || (local != "*" && !is_valid_xml_name_part(local))
        {
            return Err(anyhow!("Invalid XML name selector"));
        }
        Ok(Self {
            uri,
            local: local.to_owned(),
        })
    }

    fn matches(&self, uri: Option<&str>, local: &str) -> bool {
        (self.local == "*" || self.local == local)
            && self.uri.as_deref().is_none_or(|s| s == uri.unwrap_or(""))
    }
}

pub(crate) struct Policy {
    paths: Vec<Vec<Name>>,
    attrs: Vec<Name>,
    children: Vec<Name>,
    bytes: usize,
}

impl Policy {
    pub(crate) fn compile(input: XmlSubtreePolicy) -> Result<Self> {
        let bytes = input.max_bytes.unwrap_or(4096);
        if !(256..=65536).contains(&bytes) || !(1..=64).contains(&input.paths.len()) {
            return Err(anyhow!("Invalid XML subtree maxBytes or path count"));
        }
        let mut paths = Vec::new();
        for path in input.paths {
            if path.len() > 2048 {
                return Err(anyhow!("XML subtree path too long"));
            }
            let mut rest = path.as_str();
            let mut names = Vec::new();
            while !rest.is_empty() {
                let component = rest
                    .strip_prefix('/')
                    .ok_or_else(|| anyhow!("Expected absolute XML path"))?;
                let skip = if component.starts_with('{') {
                    component
                        .find('}')
                        .ok_or_else(|| anyhow!("Unclosed selector namespace"))?
                        + 1
                } else {
                    0
                };
                let end = component[skip..]
                    .find('/')
                    .map_or(component.len(), |i| i + skip);
                names.push(Name::parse(&component[..end])?);
                rest = &component[end..];
            }
            if !(1..=32).contains(&names.len()) {
                return Err(anyhow!("Invalid XML path depth"));
            }
            paths.push(names);
        }
        let identity = |v: Option<Vec<String>>| -> Result<Vec<Name>> {
            let names = v.unwrap_or_default();
            if names.len() > 32 {
                return Err(anyhow!("Too many XML identity selectors"));
            }
            names.iter().map(|s| Name::parse(s)).collect()
        };
        Ok(Self {
            paths,
            attrs: identity(input.identity_attributes)?,
            children: identity(input.identity_children)?,
            bytes: bytes as usize,
        })
    }
}

pub(crate) fn extract_subtrees(
    content: &str,
    policy: &Policy,
    max: Option<usize>,
) -> Result<(Vec<CodeChunk>, XmlSubtreeMetrics)> {
    validate_xml_characters(content)?;
    validate_namespace_declarations(content)?;
    let lines = collect_line_starts(content);
    let limit = max
        .unwrap_or(MAX_EXTRACTED_MARKUP_CHUNKS)
        .min(MAX_EXTRACTED_MARKUP_CHUNKS);
    let mut selection = Selection::new(policy, content, &lines);
    let mut count = ChunkCollector::prefix(0);
    parse_markup(
        content,
        &Language::Xml,
        &lines,
        &mut count,
        Some(&mut selection),
    )?;
    let matched = selection.matched;
    let indices = representative_indices(count.candidate_count, limit);
    let metrics = XmlSubtreeMetrics {
        generated: count.candidate_count as u32,
        sampled: indices.len() as u32,
        split: (count.candidate_count - matched) as u32,
        matched: matched as u32,
    };
    let mut out = ChunkCollector::selected(&indices);
    if matched == 0 {
        return Ok((
            extract_markup_chunks(content, &Language::Xml, max)?,
            metrics,
        ));
    }
    if !indices.is_empty() {
        let mut selection = Selection::new(policy, content, &lines);
        parse_markup(
            content,
            &Language::Xml,
            &lines,
            &mut out,
            Some(&mut selection),
        )?;
    }
    Ok((out.chunks, metrics))
}

struct Record {
    depth: usize,
    local: String,
    path: String,
    identity: Option<(usize, String)>,
    child: Option<(usize, String)>,
    cursor: usize,
    boundary: usize,
    parts: usize,
    output_start: usize,
}

impl Record {
    // Keep just the most recent direct-child edge that can still be used. Once
    // the next edge crosses the budget, flush there or split an oversized span.
    fn edge(
        &mut self,
        end: usize,
        finish: bool,
        selection: &Source<'_>,
        out: &mut ChunkCollector<'_>,
    ) {
        while end - self.cursor > selection.bytes || (finish && self.cursor < end) {
            let cut = if end - self.cursor <= selection.bytes {
                end
            } else if self.boundary > self.cursor {
                self.boundary
            } else {
                selection
                    .content
                    .floor_char_boundary(self.cursor + selection.bytes)
            };
            self.parts += 1;
            out.push(|| {
                let (sl, sc) =
                    source_position(selection.lines, self.cursor, selection.content.len());
                let (el, ec) = source_position(selection.lines, cut, selection.content.len());
                let mut c = create_chunk(
                    selection.content[self.cursor..cut].to_owned(),
                    sl,
                    sc,
                    el,
                    ec,
                    &Language::Xml,
                    &self.local,
                );
                c.part_index = Some(self.parts as u32);
                c.parent_name = Some(self.path.clone());
                c
            });
            self.cursor = cut;
        }
        self.boundary = end;
    }
}

struct Source<'a> {
    content: &'a str,
    lines: &'a [usize],
    bytes: usize,
}

pub(super) struct Selection<'a> {
    policy: &'a Policy,
    source: Source<'a>,
    // Each bit denotes a selector that matched the path prefix at this depth.
    masks: Vec<u64>,
    record: Option<Record>,
    matched: usize,
}

impl<'a> Selection<'a> {
    fn new(policy: &'a Policy, content: &'a str, lines: &'a [usize]) -> Self {
        Self {
            policy,
            source: Source {
                content,
                lines,
                bytes: policy.bytes,
            },
            masks: Vec::new(),
            record: None,
            matched: 0,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn event(
        &mut self,
        event: &Event<'_>,
        stack: &[ElementFrame],
        resolver: &NamespaceResolver,
        uri: Option<&str>,
        start: usize,
        end: usize,
        out: &mut ChunkCollector<'_>,
    ) -> Result<()> {
        match event {
            Event::Start(tag) | Event::Empty(tag) => {
                let depth = stack.len();
                let local = tag.local_name().into_inner();
                let mut mask = 0;
                let mut selected = false;
                let mut parent =
                    self.masks
                        .last()
                        .copied()
                        .unwrap_or(if self.policy.paths.len() == 64 {
                            u64::MAX
                        } else {
                            (1u64 << self.policy.paths.len()) - 1
                        });
                while parent != 0 && self.record.is_none() {
                    let i = parent.trailing_zeros() as usize;
                    parent &= parent - 1;
                    let path = &self.policy.paths[i];
                    if path.get(depth).is_some_and(|n| n.matches(uri, local)) {
                        mask |= 1u64 << i;
                        selected |= path.len() == depth + 1;
                    }
                }
                self.masks.push(mask);
                let mut identity = None;
                for (index, a) in tag.attributes().with_checks(false).enumerate() {
                    if index >= MAX_ATTRIBUTES_PER_ELEMENT {
                        return Err(anyhow!("Too many XML attributes"));
                    }
                    let a = a?;
                    reject_custom_refs(&a.value)?;
                    if !selected
                        || self.policy.attrs.is_empty()
                        || is_namespace_attribute(a.key.into_inner())
                        || a.value.len() > MAX_ATTRIBUTE_SOURCE_BYTES
                    {
                        continue;
                    }
                    let (ns, local) = resolver.resolve_attribute(a.key);
                    let ns = if let ResolveResult::Bound(n) = ns {
                        Some(decode_attribute_value(n.as_ref())?)
                    } else {
                        None
                    };
                    if let Some(i) = self
                        .policy
                        .attrs
                        .iter()
                        .position(|n| n.matches(ns.as_deref(), local.into_inner()))
                    {
                        if identity.as_ref().is_none_or(|(rank, _)| i < *rank) {
                            let value = normalize_whitespace(&decode_attribute_value(&a.value)?);
                            if !value.is_empty() && value.len() <= MAX_ATTRIBUTE_VALUE_BYTES {
                                identity = Some((i, value));
                            }
                        }
                    }
                }
                if selected {
                    self.matched += 1;
                    let mut path = String::new();
                    for name in stack
                        .iter()
                        .map(|f| f.qualified_name.as_str())
                        .chain(std::iter::once(tag.name().into_inner()))
                    {
                        path.push('/');
                        path.push_str(name);
                    }
                    self.record = Some(Record {
                        depth,
                        local: local.to_owned(),
                        path,
                        identity,
                        child: None,
                        cursor: start,
                        boundary: start,
                        parts: 0,
                        output_start: out.chunks.len(),
                    });
                } else if let Some(r) = self.record.as_mut().filter(|r| depth == r.depth + 1) {
                    r.edge(start, false, &self.source, out);
                    if let Some(i) = self
                        .policy
                        .children
                        .iter()
                        .position(|n| n.matches(uri, local))
                    {
                        let rank = self.policy.attrs.len() + i;
                        if r.identity.as_ref().is_none_or(|(old, _)| rank < *old) {
                            r.child = Some((rank, String::new()));
                        }
                    }
                }
                if matches!(event, Event::Empty(_)) {
                    self.close(depth, end, out);
                }
            }
            Event::End(_) => self.close(stack.len().saturating_sub(1), end, out),
            Event::DocType(_) => {
                return Err(anyhow!("DOCTYPE is not supported in XML subtree mode"))
            }
            Event::GeneralRef(r)
                if matches!(parse_reference(r.as_ref())?, ResolvedReference::Entity(_)) =>
            {
                return Err(anyhow!("Named XML entity is not supported in subtree mode"))
            }
            Event::Text(_) | Event::CData(_) | Event::GeneralRef(_) => {
                if let Some(r) = self.record.as_mut().filter(|r| stack.len() == r.depth + 2) {
                    if let Some((_, value)) = &mut r.child {
                        let text = match event {
                            Event::Text(t) => t.xml10_content(),
                            Event::CData(t) => t.xml10_content(),
                            Event::GeneralRef(r) => resolve_reference(r)?.into(),
                            _ => unreachable!(),
                        };
                        if value.len() + text.len() > MAX_ATTRIBUTE_SOURCE_BYTES {
                            r.child = None;
                        } else {
                            value.push_str(&text);
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn close(&mut self, depth: usize, end: usize, out: &mut ChunkCollector<'_>) {
        self.masks.pop();
        if let Some(r) = &mut self.record {
            if depth == r.depth + 1 {
                r.edge(end, false, &self.source, out);
                if let Some((rank, v)) = r.child.take() {
                    let v = normalize_whitespace(&v);
                    if !v.is_empty() && v.len() <= MAX_ATTRIBUTE_VALUE_BYTES {
                        r.identity = Some((rank, v));
                    }
                }
            } else if depth == r.depth {
                r.edge(end, true, &self.source, out);
                for c in &mut out.chunks[r.output_start..] {
                    c.part_count = Some(r.parts as u32);
                    if let Some((_, value)) = &r.identity {
                        c.name = Some(value.clone());
                    }
                }
                self.record = None;
            }
        }
    }
}

fn reject_custom_refs(mut s: &str) -> Result<()> {
    while let Some((_, rest)) = s.split_once('&') {
        let (name, tail) = rest
            .split_once(';')
            .ok_or_else(|| anyhow!("Unterminated XML reference"))?;
        if matches!(parse_reference(name)?, ResolvedReference::Entity(_)) {
            return Err(anyhow!("Named XML entity is not supported in subtree mode"));
        }
        s = tail;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(paths: &[&str]) -> XmlSubtreePolicy {
        XmlSubtreePolicy {
            paths: paths.iter().map(|s| s.to_string()).collect(),
            identity_attributes: Some(vec!["{}id".into()]),
            identity_children: Some(vec!["name".into(), "label".into()]),
            max_bytes: Some(256),
        }
    }

    #[test]
    fn source_positions_round_trip_and_late_identity() {
        let xml=format!("\u{feff}<all>\u{03b1}\r\n<r><x>{}</x> <x>{}</x><label>L</label><name>A<b>ignore</b>&amp;B</name></r><r id='later'/></all>","a".repeat(160),"\u{1f980}".repeat(200));
        let (out, m) = extract_subtrees(
            &xml,
            &Policy::compile(options(&["/all/r", "/all/r/*"])).unwrap(),
            None,
        )
        .unwrap();
        assert_eq!(m.matched, 2);
        assert!(m.split >= 3);
        assert_eq!(out.len(), m.generated as usize);
        let lines = collect_line_starts(&xml);
        let mut covered = String::new();
        for (i, c) in out.iter().enumerate() {
            let start = lines[c.start_line as usize - 1] + c.start_col as usize;
            let end = lines[c.end_line as usize - 1] + c.end_col as usize;
            assert_eq!(&xml[start..end], c.content);
            assert!(c.content.len() <= 256);
            covered.push_str(&c.content);
            assert_eq!(c.parent_name.as_deref(), Some("/all/r"));
            if i + 1 < out.len() {
                assert_eq!(c.part_index, Some(i as u32 + 1));
                assert_eq!(c.part_count, Some(out.len() as u32 - 1));
                assert_eq!(c.name.as_deref(), Some("A&B"));
            }
        }
        assert_eq!(
            covered,
            xml[xml.find("<r>").unwrap()..xml.find("</all>").unwrap()]
        );
        assert!(out[0].content.ends_with("</x> "));
        assert_eq!(out.last().unwrap().name.as_deref(), Some("later"));
    }

    #[test]
    fn exact_namespace_paths_and_attribute_priority() {
        let xml="<root xmlns='u' xmlns:n='http://a/b' xmlns:p='http://a/b'><n:i id='no' p:id='yes'/><i/><i xmlns=''/></root>";
        let mut opts = options(&["/{u}root/{http://a/b}i", "/*/{}i"]);
        opts.identity_attributes = Some(vec!["{http://a/b}id".into(), "id".into()]);
        let (out, m) = extract_subtrees(xml, &Policy::compile(opts).unwrap(), None).unwrap();
        assert_eq!(m.matched, 2);
        assert_eq!(out[0].name.as_deref(), Some("yes"));
        assert_eq!(out[0].parent_name.as_deref(), Some("/root/n:i"));
        assert_eq!(out[1].content, "<i xmlns=''/>");
    }

    #[test]
    fn representative_parts_validate_tail_even_at_zero() {
        let doc = format!(
            "<r>{}</r>",
            (0..1000)
                .map(|i| format!("<e id='{i}'/>"))
                .collect::<String>()
        );
        let p = Policy::compile(options(&["/r/*"])).unwrap();
        let (out, m) = extract_subtrees(&doc, &p, Some(3)).unwrap();
        assert_eq!(
            (m.generated, m.sampled, m.split, m.matched),
            (1000, 3, 0, 1000)
        );
        assert_eq!(out[0].name.as_deref(), Some("0"));
        assert_eq!(out[2].name.as_deref(), Some("999"));
        for cap in [0, 1] {
            for invalid in [
                "<r><e/><q:x/></r>",
                "<r><e/><t></r>",
                "<r><e/>&external;</r>",
                "<r><e/><t a='&custom;'/></r>",
                "<!DOCTYPE r><r><e/></r>",
            ] {
                assert!(
                    extract_subtrees(invalid, &p, Some(cap)).is_err(),
                    "{invalid}"
                );
            }
        }
    }

    #[test]
    fn fallback_and_policy_limits() {
        let p = Policy::compile(options(&["/not/selected"])).unwrap();
        let doc = "<r><e>keep</e></r>";
        let (out, m) = extract_subtrees(doc, &p, None).unwrap();
        assert_eq!(
            out[0].content,
            extract_markup_chunks(doc, &Language::Xml, None).unwrap()[0].content
        );
        assert_eq!((m.matched, m.generated, m.sampled), (0, 0, 0));
        for bad in ["//r", "r", "/r/", "/p:r", "/{unclosed/r", "/{x{y}r"] {
            assert!(Policy::compile(options(&[bad])).is_err());
        }
        let mut opts = options(&["/*"]);
        opts.max_bytes = None;
        assert_eq!(Policy::compile(opts).unwrap().bytes, 4096);
        for size in [255, 65537] {
            let mut opts = options(&["/*"]);
            opts.max_bytes = Some(size);
            assert!(Policy::compile(opts).is_err());
        }
    }
}
