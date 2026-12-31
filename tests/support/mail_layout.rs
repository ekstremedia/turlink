//! The inline artwork is shared. Return only the message-specific images for privacy checks.
use laravel::mail::{Attachment, Email};

/// Every picture is embedded and the text part stands on its own without the fallback link or image URLs.
pub fn pictures<'a>(message: &'a Email, scene: &str) -> &'a [Attachment] {
    let html = message.html().unwrap();
    let text = message.text().unwrap();
    let [pictures @ .., header, icon] = message.attachments() else {
        panic!("missing the illustrated header or the TurLink icon")
    };
    assert_eq!(header.file_name(), scene);
    assert_eq!(header.mime_type(), "image/jpeg");
    assert_eq!(icon.file_name(), "turlink-icon.png");
    assert_eq!(icon.mime_type(), "image/png");
    assert_eq!(html.matches("<img ").count(), message.attachments().len());
    for image in message.attachments() {
        let cid = image.content_id().expect("every image is inline");
        assert!(html.contains(&format!(r#"src="cid:{cid}""#)));
        assert!(image.url().is_none());
    }
    assert!(!text.contains("cid:"));
    assert_eq!(text.matches("://").count(), 1);
    pictures
}
