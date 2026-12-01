/* 轻记 · Windows DPAPI 封装
 *
 * 用途：保护云存储的 QQ 邮箱授权码。授权码等同于邮箱密码，不能以明文
 * 落在配置文件里。DPAPI（CryptProtectData）由 Windows 提供，密文只有
 * 当前 Windows 用户在本机才能解开，符合「每用户一份配置」的定位。
 */
use crate::imap::utf7;

#[cfg(windows)]
mod imp {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };

    fn blob_from(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        }
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob_from(data);
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        // 1 = CRYPTPROTECT_UI_FORBIDDEN：不弹 UI
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(), // 无描述
                std::ptr::null(), // 无附加熵
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err("CryptProtectData 失败".into());
        }
        let data = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
        unsafe {
            LocalFree(out.pbData as *mut core::ffi::c_void);
        }
        Ok(data)
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob_from(data);
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err("CryptUnprotectData 失败".into());
        }
        let data = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
        unsafe {
            LocalFree(out.pbData as *mut core::ffi::c_void);
        }
        Ok(data)
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn protect(_data: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前系统不支持 DPAPI".into())
    }
    pub fn unprotect(_data: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前系统不支持 DPAPI".into())
    }
}

/// 加密授权码，返回 base64 文本
pub fn dpapi_protect_b64(plain: &str) -> Result<String, String> {
    let enc = imp::protect(plain.as_bytes())?;
    Ok(utf7::b64_encode(&enc))
}

/// 解密授权码（base64 → 明文）
pub fn dpapi_unprotect_b64(b64: &str) -> Result<String, String> {
    let raw = utf7::b64_decode(b64);
    let dec = imp::unprotect(&raw)?;
    String::from_utf8(dec).map_err(|e| format!("解码结果不是合法 UTF-8：{}", e))
}

/// 兼容入口：解密裸字节（供 cloud.rs 使用）
pub fn dpapi_unprotect(raw: &[u8]) -> Result<String, String> {
    let dec = imp::unprotect(raw)?;
    String::from_utf8(dec).map_err(|e| format!("解码结果不是合法 UTF-8：{}", e))
}

#[cfg(test)]
mod tests {
    #[test]
    fn base64往返() {
        use crate::imap::utf7;
        let s = "abc中文123";
        let e = utf7::b64_encode(s.as_bytes());
        assert_eq!(String::from_utf8(utf7::b64_decode(&e)).unwrap(), s);
    }

    #[cfg(windows)]
    #[test]
    fn dpapi往返() {
        let plain = "测试授权码-ABC123";
        let enc = super::dpapi_protect_b64(plain).expect("加密应成功");
        assert_ne!(&enc[..], plain, "密文不应等于明文");
        let dec = super::dpapi_unprotect_b64(&enc).expect("解密应成功");
        assert_eq!(dec, plain);
    }
}
