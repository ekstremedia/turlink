//! Keep the disk chosen for new route photos separate from the disks holding earlier uploads.

use std::path::{Component, PathBuf};
use std::str::FromStr;

use laravel::config::filesystems::{DiskConfig, Filesystems, LocalDisk, S3Disk};
use laravel::config::{self, Env};
use laravel::time::ToSpan;

/// Record this name with each upload so switching the default leaves existing photos on their original disk.
pub fn selected() -> String {
    laravel::config().filesystems.default.clone()
}

#[config::section]
fn filesystems(env: &Env) -> Filesystems {
    let mut disks = Filesystems::from_env(env);
    disks.default = env
        .get::<UploadDisk>("FILESYSTEM_DISK")
        .map_or_else(|| "local".to_owned(), |disk| disk.0);

    // No HTTP mount. Both renditions must go through the same access checks as their album.
    let root = env
        .get::<PrivateRoot>("FILESYSTEM_LOCAL_ROOT")
        .map_or_else(|| PathBuf::from("storage/app/private"), |root| root.0);
    disks.add_disk("local", LocalDisk::new(root));

    let aws = match disks.disks.remove("s3") {
        Some(DiskConfig::S3(disk)) => disk,
        _ => S3Disk::from_env(env),
    };
    if disks.default == "s3" || !aws.bucket.is_empty() {
        env.require::<String>("AWS_BUCKET");
        let _ = env.get::<Endpoint>("AWS_ENDPOINT");
        // IAM roles work without static keys. A half-filled pair must not silently switch to a role.
        if env.get::<String>("AWS_ACCESS_KEY_ID").is_some() || env.get::<String>("AWS_SECRET_ACCESS_KEY").is_some() {
            env.require::<String>("AWS_ACCESS_KEY_ID");
            env.require::<String>("AWS_SECRET_ACCESS_KEY");
        }
    }
    disks.add_disk("s3", bounded(aws));

    // An unused disk has an empty bucket. Laravel refuses to open it, but tests can still install a fake.
    let mut r2 = S3Disk::new("", "auto").path_style();
    if disks.default == "r2" || env.get::<String>("R2_BUCKET").is_some() {
        r2.bucket = env.require("R2_BUCKET");
        r2 = r2
            .endpoint(env.require::<Endpoint>("R2_ENDPOINT").0)
            .credentials(
                env.require::<String>("R2_ACCESS_KEY_ID"),
                env.require::<String>("R2_SECRET_ACCESS_KEY"),
            )
            .prefix(env.get::<String>("R2_PREFIX").unwrap_or_default());
    }
    disks.add_disk("r2", bounded(r2));
    disks
}

fn bounded(disk: S3Disk) -> S3Disk {
    disk.connect_timeout(3.seconds()).timeout(15.seconds())
}

/// Never send a private photo over plain HTTP, except to a test server on the same machine.
#[derive(Default)]
struct Endpoint(String);

impl FromStr for Endpoint {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let uri = value.parse::<hyper::Uri>().map_err(|_| "expected an HTTPS endpoint")?;
        match (uri.scheme_str(), uri.host()) {
            (Some("https"), Some(_)) | (Some("http"), Some("127.0.0.1" | "[::1]" | "localhost")) => {
                Ok(Self(value.to_owned()))
            }
            _ => Err("use HTTPS for private photo storage"),
        }
    }
}

struct UploadDisk(String);

impl FromStr for UploadDisk {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "local" | "s3" | "r2" => Ok(Self(value.to_owned())),
            _ => Err("choose local, s3 or r2 for route photos"),
        }
    }
}

struct PrivateRoot(PathBuf);

impl FromStr for PrivateRoot {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let path = PathBuf::from(value);
        if path
            .components()
            .any(|component| component == Component::ParentDir || component.as_os_str().eq_ignore_ascii_case("public"))
        {
            return Err("choose a private directory outside the web root");
        }
        Ok(Self(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use laravel::storage::StorageManager;
    use std::path::Path;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[test]
    fn local_is_private_even_when_an_earlier_disk_is_still_configured() {
        for (env, root, has_bucket) in [
            (Env::default(), "storage/app/private", false),
            (
                Env::from_iter([("FILESYSTEM_LOCAL_ROOT", "/mnt/photos"), ("AWS_BUCKET", "old-album")]),
                "/mnt/photos",
                true,
            ),
        ] {
            let disks = filesystems(&env);
            env.validate().unwrap();
            assert_eq!(disks.default, "local");
            let DiskConfig::Local(local) = &disks.disks["local"] else {
                panic!()
            };
            assert_eq!(local.root, Path::new(root));
            assert!(!local.public);
            assert!(local.mount.is_none());
            let manager = StorageManager::new(&disks, Path::new("."));
            assert_eq!(manager.disk("s3").is_ok(), has_bucket);
            assert!(manager.disk("r2").is_err());
        }
    }

    #[test]
    fn application_tests_can_fake_every_disk_without_credentials() {
        let manager = StorageManager::new(&filesystems(&Env::default()), Path::new("."));
        for name in ["local", "s3", "r2"] {
            manager.fake(name).unwrap();
        }
        for name in ["local", "s3", "r2"] {
            assert!(manager.disk(name).is_ok());
        }
    }

    #[test]
    fn public_unknown_and_incomplete_storage_fail_at_startup() {
        for (key, value) in [
            ("FILESYSTEM_DISK", "public"),
            ("FILESYSTEM_DISK", "typo"),
            ("FILESYSTEM_DISK", "s3"),
            ("FILESYSTEM_DISK", "r2"),
            ("FILESYSTEM_LOCAL_ROOT", "public/photos"),
            ("FILESYSTEM_LOCAL_ROOT", "/app/storage/app/public"),
            ("FILESYSTEM_LOCAL_ROOT", "storage/../public"),
        ] {
            let env = Env::from_iter([(key, value)]);
            filesystems(&env);
            assert!(env.validate().is_err(), "{key}={value}");
        }
        let env = Env::from_iter([("AWS_BUCKET", "example"), ("AWS_ACCESS_KEY_ID", "partial")]);
        filesystems(&env);
        assert!(env.validate().is_err());
        let env = Env::from_iter([
            ("AWS_BUCKET", "example"),
            ("AWS_ENDPOINT", "http://objects.example.test"),
        ]);
        filesystems(&env);
        assert!(env.validate().is_err());
        let env = Env::from_iter([("R2_BUCKET", "example"), ("AWS_BUCKET", "aws")]);
        filesystems(&env);
        let error = env.validate().unwrap_err().to_string();
        for key in ["R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] {
            assert!(error.contains(key));
        }
    }

    #[tokio::test]
    async fn both_cloud_disks_put_get_and_delete_on_their_own_private_prefix() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let env = Env::from_iter([
            ("FILESYSTEM_DISK", "r2"),
            ("R2_ENDPOINT", endpoint.as_str()),
            ("R2_BUCKET", "r2-bucket"),
            ("R2_PREFIX", "new"),
            ("R2_ACCESS_KEY_ID", "r2-test"),
            ("R2_SECRET_ACCESS_KEY", "synthetic-r2"),
            ("AWS_ENDPOINT", endpoint.as_str()),
            ("AWS_BUCKET", "aws-bucket"),
            ("AWS_PREFIX", "old"),
            ("AWS_DEFAULT_REGION", "eu-west-1"),
            ("AWS_USE_PATH_STYLE_ENDPOINT", "true"),
            ("AWS_ACCESS_KEY_ID", "aws-test"),
            ("AWS_SECRET_ACCESS_KEY", "synthetic-aws"),
        ]);
        let disks = filesystems(&env);
        env.validate().unwrap();
        assert_eq!(disks.default, "r2");
        let manager = StorageManager::new(&disks, Path::new("."));
        for (name, prefix, key, region) in [
            ("r2", "r2-bucket/new", "r2-test", "auto"),
            ("s3", "aws-bucket/old", "aws-test", "eu-west-1"),
        ] {
            let DiskConfig::S3(settings) = &disks.disks[name] else {
                panic!()
            };
            assert!(settings.timeout.is_some() && settings.connect_timeout.is_some());
            let disk = manager.disk(name).unwrap();
            let client = async {
                disk.put("photo.avif", "picture").await.unwrap();
                assert_eq!(disk.get("photo.avif").await.unwrap(), "picture");
                disk.delete("photo.avif").await.unwrap();
            };
            let server = async {
                for method in ["PUT", "GET", "DELETE"] {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut stream = BufReader::new(stream);
                    let mut headers = String::new();
                    while !headers.ends_with("\r\n\r\n") {
                        assert_ne!(stream.read_line(&mut headers).await.unwrap(), 0);
                    }
                    assert!(headers.starts_with(&format!("{method} /{prefix}/photo.avif")));
                    assert!(headers.contains(&format!("Credential={key}/")));
                    assert!(headers.contains(&format!("/{region}/s3/aws4_request")));
                    let headers = headers.to_ascii_lowercase();
                    assert!(!headers.contains("x-amz-acl"));
                    if method == "PUT" {
                        if headers.contains("expect: 100-continue") {
                            stream
                                .get_mut()
                                .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
                                .await
                                .unwrap();
                        }
                        let length = headers
                            .lines()
                            .find_map(|line| line.strip_prefix("content-length: "))
                            .unwrap();
                        let mut data = vec![0; length.parse().unwrap()];
                        stream.read_exact(&mut data).await.unwrap();
                        assert!(data.windows(7).any(|bytes| bytes == b"picture"));
                    }
                    let body = if method == "GET" { "picture" } else { "" };
                    let status = if method == "DELETE" { "204 No Content" } else { "200 OK" };
                    let reply = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    stream.get_mut().write_all(reply.as_bytes()).await.unwrap();
                }
            };
            tokio::time::timeout(Duration::from_secs(15), async { tokio::join!(server, client) })
                .await
                .unwrap();
        }
    }
}
