//! The bounded, namespace-aware pull reader under the feed and the GML: elements and their text, one at a
//! time. It refuses what neither needs (a DTD, any entity but the five of XML and character references, an
//! XLink to somewhere else, another encoding than UTF-8) and what could exhaust memory (a token or an
//! element's text over the limit, deep nesting). A document that ends early is an error, not a short one.

use std::io::{self, BufRead, Read};

use quick_xml::XmlVersion;
use quick_xml::errors::SyntaxError;
use quick_xml::escape::resolve_predefined_entity;
use quick_xml::events::{BytesStart, Event};
use quick_xml::name::{Namespace as Uri, ResolveResult};
use quick_xml::reader::NsReader;

use super::{Failure, Limits, Reason};

pub(super) const GML_URI: &str = "http://www.opengis.net/gml/3.2";
/// The product specification of 2017-12-10, the only version of the schema that is read.
pub(super) const APP_URI: &str = "http://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210";
pub(super) const ATOM_URI: &str = "http://www.w3.org/2005/Atom";
const XLINK_URI: &str = "http://www.w3.org/1999/xlink";

/// The namespaces that mean something here. Which prefix a document uses for them does not matter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Namespace {
    Gml,
    App,
    Atom,
    Other,
}

/// An element that has just been opened.
#[derive(Debug)]
pub(super) struct Element {
    pub namespace: Namespace,
    pub name: String,
    /// The attributes without a namespace, which are the ones GML and Atom give a meaning.
    attributes: Vec<(String, String)>,
}

impl Element {
    pub fn is(&self, namespace: Namespace, name: &str) -> bool {
        self.namespace == namespace && self.name == name
    }

    pub fn attribute(&self, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

/// What one step of the document is, once comments and the like are gone.
enum Token {
    Open(Element),
    Close,
    Text(String),
    End,
}

/// A document being read. Every element that [`child`](Self::child) or [`root`](Self::root) hands out has
/// to be consumed: by [`child`](Self::child) until it answers `None`, by [`text`](Self::text) or by
/// [`skip`](Self::skip).
pub(super) struct Document<R> {
    reader: NsReader<Bounded<R>>,
    buffer: Vec<u8>,
    depth: usize,
    max_depth: usize,
    max_text: usize,
    max_coordinates: usize,
}

impl<R: BufRead> Document<R> {
    pub fn new(source: R, limits: &Limits) -> Self {
        let mut reader = NsReader::from_reader(Bounded {
            source,
            since_token: 0,
            limit: limits.max_token_bytes,
        });
        reader.config_mut().expand_empty_elements = true;

        Self {
            reader,
            buffer: Vec::new(),
            depth: 0,
            max_depth: limits.max_depth,
            max_text: limits.max_text_bytes,
            max_coordinates: limits.max_token_bytes,
        }
    }

    /// The document element.
    pub fn root(&mut self) -> Result<Element, Failure> {
        loop {
            match self.token()? {
                Token::Open(element) => return Ok(element),
                Token::Text(text) if is_blank(&text) => {}
                Token::End => return Err(Reason::XmlTruncated.into()),
                Token::Text(_) | Token::Close => return Err(Reason::XmlMalformed.into()),
            }
        }
    }

    /// The next child of the element being read, or `None` once that element has closed.
    pub fn child(&mut self) -> Result<Option<Element>, Failure> {
        loop {
            match self.token()? {
                Token::Open(element) => return Ok(Some(element)),
                Token::Close => return Ok(None),
                Token::Text(text) if is_blank(&text) => {}
                Token::Text(_) => return Err(Reason::XmlMalformed.into()),
                Token::End => return Err(Reason::XmlTruncated.into()),
            }
        }
    }

    /// The text of the element being read, which may have no elements of its own. It closes it. It is short:
    /// some of these are kept, and all of them come from the file.
    pub fn text(&mut self) -> Result<String, Failure> {
        self.text_within(self.max_text)
    }

    /// [`text`](Self::text) for a line's coordinates, the one text that is long. It may fill a whole token.
    pub fn coordinates(&mut self) -> Result<String, Failure> {
        self.text_within(self.max_coordinates)
    }

    fn text_within(&mut self, limit: usize) -> Result<String, Failure> {
        let mut text = String::new();

        loop {
            match self.token()? {
                Token::Text(part) if text.is_empty() => text = part,
                Token::Text(part) => text.push_str(&part),
                Token::Close => return Ok(text),
                Token::Open(_) => return Err(Reason::UnexpectedElement.into()),
                Token::End => return Err(Reason::XmlTruncated.into()),
            }

            if text.len() > limit {
                return Err(Reason::XmlTokenTooLong.into());
            }
        }
    }

    /// Passes over the element being read and all inside it, under the same rules.
    pub fn skip(&mut self) -> Result<(), Failure> {
        let parent = self.depth.saturating_sub(1);

        while self.depth > parent {
            if let Token::End = self.token()? {
                return Err(Reason::XmlTruncated.into());
            }
        }

        Ok(())
    }

    /// After the document element has closed: nothing but space and comments may follow. It reads to the
    /// very end, which is also where a ZIP member's checksum is verified.
    pub fn finish(&mut self) -> Result<(), Failure> {
        loop {
            match self.token()? {
                Token::End => return Ok(()),
                Token::Text(text) if is_blank(&text) => {}
                Token::Text(_) | Token::Open(_) | Token::Close => {
                    return Err(Reason::XmlMalformed.into());
                }
            }
        }
    }

    fn token(&mut self) -> Result<Token, Failure> {
        loop {
            self.buffer.clear();
            self.reader.get_mut().since_token = 0;

            let event = self.reader.read_event_into(&mut self.buffer).map_err(failure)?;

            let token = match event {
                Event::Start(start) => {
                    self.depth += 1;
                    if self.depth > self.max_depth {
                        return Err(Reason::XmlTooDeep.into());
                    }

                    Token::Open(element(&self.reader, &start)?)
                }
                Event::End(_) => {
                    self.depth = self.depth.checked_sub(1).ok_or(Reason::XmlMalformed)?;
                    Token::Close
                }
                Event::Text(text) => Token::Text(text.xml10_content().into_owned()),
                Event::CData(data) => Token::Text(data.xml10_content().into_owned()),
                Event::GeneralRef(reference) => {
                    let text = match reference.resolve_char_ref().map_err(failure)? {
                        Some(character) => character.to_string(),
                        None => resolve_predefined_entity(&reference)
                            .ok_or(Reason::XmlEntity)?
                            .to_owned(),
                    };
                    Token::Text(text)
                }
                Event::Decl(declaration) => {
                    if let Some(encoding) = declaration.encoding() {
                        let encoding = encoding.map_err(|_| Reason::XmlMalformed)?;
                        if !encoding.eq_ignore_ascii_case("utf-8") {
                            return Err(Reason::XmlEncoding.into());
                        }
                    }
                    continue;
                }
                Event::DocType(_) => return Err(Reason::XmlDoctype.into()),
                Event::Comment(_) | Event::PI(_) => continue,
                // `expand_empty_elements` turns `<a/>` into a start and an end.
                Event::Empty(_) => return Err(Reason::XmlMalformed.into()),
                Event::Eof => Token::End,
            };

            return Ok(token);
        }
    }
}

fn element<R>(reader: &NsReader<R>, start: &BytesStart) -> Result<Element, Failure> {
    let (namespace, name) = reader.resolver().resolve_element(start.name());
    let namespace = match namespace {
        ResolveResult::Bound(Uri(GML_URI)) => Namespace::Gml,
        ResolveResult::Bound(Uri(APP_URI)) => Namespace::App,
        ResolveResult::Bound(Uri(ATOM_URI)) => Namespace::Atom,
        ResolveResult::Bound(_) | ResolveResult::Unbound => Namespace::Other,
        ResolveResult::Unknown(_) => return Err(Reason::XmlMalformed.into()),
    };

    let mut attributes = Vec::new();
    for attribute in start.attributes() {
        let attribute = attribute.map_err(|_| Reason::XmlMalformed)?;
        let (bound, key) = reader.resolver().resolve_attribute(attribute.key);
        // Normalising also refuses an entity that XML does not define.
        let value = attribute
            .normalized_value(XmlVersion::Implicit1_0)
            .map_err(|_| Reason::XmlEntity)?;

        match bound {
            ResolveResult::Bound(Uri(XLINK_URI)) => {
                return Err(Reason::XmlExternalReference.into());
            }
            ResolveResult::Unbound if attribute.key.as_ref() != "xmlns" => {
                attributes.push((key.as_ref().to_owned(), value.into_owned()));
            }
            _ => {}
        }
    }

    Ok(Element {
        namespace,
        name: name.as_ref().to_owned(),
        attributes,
    })
}

fn is_blank(text: &str) -> bool {
    text.chars().all(|character| character.is_ascii_whitespace())
}

/// The parser's and the input's errors as our codes. Their messages quote the document, so they are
/// dropped.
fn failure(error: quick_xml::Error) -> Failure {
    match error {
        quick_xml::Error::Io(error) => input_failure(&error),
        // `<!` that starts nothing XML knows. Every other syntax error is the input ending inside a tag,
        // comment or declaration.
        quick_xml::Error::Syntax(SyntaxError::InvalidBangMarkup) => Reason::XmlMalformed.into(),
        quick_xml::Error::Syntax(_) => Reason::XmlTruncated.into(),
        quick_xml::Error::Encoding(_) => Reason::XmlEncoding.into(),
        quick_xml::Error::Escape(_) => Reason::XmlEntity.into(),
        _ => Reason::XmlMalformed.into(),
    }
}

/// An error from under the parser: our own ceilings ([`Ceiling`]), or a damaged archive.
fn input_failure(error: &io::Error) -> Failure {
    match error.get_ref().and_then(|inner| inner.downcast_ref::<Ceiling>()) {
        Some(Ceiling(reason)) => (*reason).into(),
        None => Failure {
            reason: Reason::ArchiveCorrupt,
            feature: None,
            detail: Some(error.kind().to_string()),
        },
    }
}

/// A limit hit inside a `Read`, which can only answer with an [`io::Error`].
#[derive(Debug, thiserror::Error)]
#[error("{}", .0.code())]
pub(super) struct Ceiling(pub Reason);

/// Lets the parser see at most `limit` bytes of one token: it collects a whole tag or text before it hands
/// it on, so this is what keeps a token from growing without end.
struct Bounded<R> {
    source: R,
    since_token: usize,
    limit: usize,
}

impl<R: BufRead> Read for Bounded<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let available = self.fill_buf()?;
        let count = available.len().min(buffer.len());
        buffer[..count].copy_from_slice(&available[..count]);
        self.consume(count);

        Ok(count)
    }
}

impl<R: BufRead> BufRead for Bounded<R> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        let left = self.limit.saturating_sub(self.since_token);
        let available = self.source.fill_buf()?;

        if left == 0 && !available.is_empty() {
            return Err(io::Error::other(Ceiling(Reason::XmlTokenTooLong)));
        }

        Ok(&available[..available.len().min(left)])
    }

    fn consume(&mut self, amount: usize) {
        self.since_token += amount;
        self.source.consume(amount);
    }
}
