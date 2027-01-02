//! Value types shared across the application, organised by domain.

pub mod browser_names;
pub(crate) mod clashes;
pub mod community;
pub mod cursor;
pub mod design;
pub mod dev_site;
pub(crate) mod friend_mail;
pub(crate) mod gravatar;
pub mod ground;
pub mod hex;
pub mod locale;
pub mod map_link;
pub mod mark;
pub mod mark_browser;
pub mod moved;
pub mod passkeys;
pub mod place_names;
pub mod public_pages;
pub mod radar;
pub(crate) mod registration_proof;
pub mod retention;
pub mod route_catalogue;
#[allow(dead_code)] // Until the suggestions use it.
pub(crate) mod route_changes;
pub(crate) mod route_photo_image;
pub mod route_photo_storage;
pub(crate) mod security_mail;
pub mod smtp;
pub mod tech_stack;
pub mod time;
pub(crate) mod updates;
pub(crate) mod walk_card;
pub mod warnings;

pub use locale::Locale;
