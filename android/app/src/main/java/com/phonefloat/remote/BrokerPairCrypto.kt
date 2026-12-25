package com.phonefloat.remote

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** 与 Node F01 `sealTokenEnvelope` 返回的信封 7 键一一对应（不含 secret/token 明文字段）。 */
data class TokenEnvelopeDto(
    val v: Int,
    val alg: String,
    val ephPubKey: String,
    val iv: String,
    val ciphertext: String,
    val tag: String,
    val expiresAt: Long
)

/**
 * F12 Broker 配对信封加解密（纯 JCA / 纯 JVM，零 android.* 与 org.json 依赖，minSdk 26+ 支持 java.util.Base64）。
 * 铁律：pairingId 与 deviceNonce 一律取完整字符串 UTF-8 字节，绝不 trim、绝不 take/substring 截断。
 */
object BrokerPairCrypto {
    const val TOKEN_ENVELOPE_ALG: String = "ECDH-P256-HKDF-SHA256-A256GCM"
    private const val HKDF_INFO_TEXT = "phonefloat-broker-token-envelope-v1"

    private fun ecParameterSpec(): ECParameterSpec {
        val ap = AlgorithmParameters.getInstance("EC")
        ap.init(ECGenParameterSpec("secp256r1"))
        return ap.getParameterSpec(ECParameterSpec::class.java)
    }

    private fun b64EncodeUrl(bytes: ByteArray): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    private fun b64DecodeUrl(s: String): ByteArray {
        require(s.isNotEmpty() && s.length <= 512) { "base64url 字段为空或超长" }
        return try {
            Base64.getUrlDecoder().decode(s)
        } catch (e: IllegalArgumentException) {
            throw IllegalArgumentException("base64url 字段解码失败", e)
        }
    }

    private fun toFixed32(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        val unsigned = if (raw.size == 33 && raw[0].toInt() == 0) raw.copyOfRange(1, 33) else raw
        require(unsigned.size <= 32) { "P-256 坐标超过 32 字节" }
        if (unsigned.size == 32) return unsigned
        val out = ByteArray(32)
        System.arraycopy(unsigned, 0, out, 32 - unsigned.size, unsigned.size)
        return out
    }

    /** 将 P-256 公钥编码为 65 字节 SEC1 未压缩点（0x04 || X || Y）的 base64url 无填充字符串（87 字符）。 */
    fun encodeUncompressedPublicKey(publicKey: PublicKey): String {
        require(publicKey is ECPublicKey) { "需要 P-256 ECPublicKey" }
        val w = publicKey.w
        val x = toFixed32(w.affineX)
        val y = toFixed32(w.affineY)
        val raw = ByteArray(65)
        raw[0] = 0x04
        System.arraycopy(x, 0, raw, 1, 32)
        System.arraycopy(y, 0, raw, 33, 32)
        return b64EncodeUrl(raw)
    }

    /** 严格校验 65 字节 SEC1 未压缩点（前缀 0x04、坐标范围与 P-256 曲线方程），非法点直接抛 IllegalArgumentException。 */
    internal fun decodeUncompressedPublicKey(b64: String): ECPublicKey {
        require(b64.length == 87 && b64.matches(Regex("^[A-Za-z0-9_-]{87}$"))) { "ephPubKey/clientPubKey 必须为 87 字符 base64url" }
        val raw = b64DecodeUrl(b64)
        require(raw.size == 65 && raw[0].toInt() == 0x04) { "公钥必须为 65 字节未压缩点" }
        val xBytes = raw.copyOfRange(1, 33)
        val yBytes = raw.copyOfRange(33, 65)
        val x = BigInteger(1, xBytes)
        val y = BigInteger(1, yBytes)
        val params = ecParameterSpec()
        val p = (params.curve.field as java.security.spec.ECFieldFp).p
        require(x > BigInteger.ZERO && x < p && y > BigInteger.ZERO && y < p) { "公钥坐标超出域范围" }
        // 曲线方程校验：y^2 ≡ x^3 + a*x + b (mod p)，防无效曲线点攻击
        val lhs = y.modPow(BigInteger.valueOf(2), p)
        val rhs = x.multiply(x).multiply(x)
            .add(params.curve.a.multiply(x))
            .add(params.curve.b)
            .mod(p)
        require(lhs == rhs) { "公钥不在 secp256r1 曲线上" }
        val kf = KeyFactory.getInstance("EC")
        val spec = ECPublicKeySpec(ECPoint(x, y), params)
        return kf.generatePublic(spec) as ECPublicKey
    }

    fun generateDeviceNonce(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return b64EncodeUrl(bytes)
    }

    fun generateEphemeralKeyPair(): KeyPair {
        val gen = KeyPairGenerator.getInstance("EC")
        gen.initialize(ECGenParameterSpec("secp256r1"), SecureRandom())
        return gen.generateKeyPair()
    }

    private fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        require(length in 1..255 * 32) { "HKDF 输出长度非法" }
        val mac = Mac.getInstance("HmacSHA256")
        // RFC 5869 Extract: PRK = HMAC-Hash(salt, IKM)
        mac.init(SecretKeySpec(salt, "HmacSHA256"))
        val prk = mac.doFinal(ikm)
        try {
            // RFC 5869 Expand: T(i) = HMAC-Hash(PRK, T(i-1) | info | i)
            mac.init(SecretKeySpec(prk, "HmacSHA256"))
            val out = ByteArray(length)
            var previous = ByteArray(0)
            var written = 0
            var counter = 1
            while (written < length) {
                mac.update(previous)
                mac.update(info)
                mac.update(byteArrayOf(counter.toByte()))
                previous = mac.doFinal()
                val n = minOf(previous.size, length - written)
                System.arraycopy(previous, 0, out, written, n)
                written += n
                counter++
            }
            previous.fill(0)
            return out
        } finally {
            prk.fill(0)
        }
    }

    private fun deriveKeyAndAad(
        privateKey: PrivateKey,
        ephPub: ECPublicKey,
        pairingId: String,
        deviceNonce: String
    ): Pair<ByteArray, ByteArray> {
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(privateKey)
        ka.doPhase(ephPub, true)
        val rawZ = ka.generateSecret()
        val ikm = ByteArray(32)
        if (rawZ.size >= 32) {
            // P-256 ECDH 共享秘密定长 32B；若提供方输出前导零剥离后的 32B 直接拷贝
            System.arraycopy(rawZ, rawZ.size - 32, ikm, 0, 32)
        } else {
            // 左补零到 32B（与 Node F01 左补零规则一致）
            System.arraycopy(rawZ, 0, ikm, 32 - rawZ.size, rawZ.size)
        }
        rawZ.fill(0)

        val pairIdBytes = pairingId.toByteArray(Charsets.UTF_8)
        val nonceBytes = deviceNonce.toByteArray(Charsets.UTF_8) // 完整 UTF-8，绝不截断
        // salt 输入 = pairingIdBytes + 0x3A(':') + 完整 deviceNonceBytes
        val saltInput = pairIdBytes + byteArrayOf(0x3A.toByte()) + nonceBytes
        val salt = MessageDigest.getInstance("SHA-256").digest(saltInput)
        saltInput.fill(0)

        val infoBytes = HKDF_INFO_TEXT.toByteArray(Charsets.UTF_8) // 完整 35 字节
        val key = hkdfSha256(ikm, salt, infoBytes, 32)
        ikm.fill(0)
        salt.fill(0)

        // AAD = pairingIdBytes + 0x7C('|'，单字节竖线不含反斜杠) + 完整 deviceNonceBytes
        val aad = pairIdBytes + byteArrayOf(0x7C.toByte()) + nonceBytes
        return Pair(key, aad)
    }

    /**
     * 4 参数解密信封（固定签名不变）：
     * 校验 v/alg/IV/tag/曲线点 → ECDH → HKDF-SHA256（35B info）→ AES-256-GCM（ciphertext+tag 拼接 doFinal）→ 校验 pfd_ 52 字符格式。
     */
    fun decryptTokenEnvelope(
        privateKey: PrivateKey,
        envelope: TokenEnvelopeDto,
        pairingId: String,
        deviceNonce: String
    ): String {
        require(envelope.v == 1) { "不支持信封版本 v=${envelope.v}" }
        require(envelope.alg == TOKEN_ENVELOPE_ALG) { "信封算法标识不匹配: ${envelope.alg}" }
        val ephPub = decodeUncompressedPublicKey(envelope.ephPubKey)
        val ivBytes = b64DecodeUrl(envelope.iv)
        val ctBytes = b64DecodeUrl(envelope.ciphertext)
        val tagBytes = b64DecodeUrl(envelope.tag)
        require(ivBytes.size == 12) { "GCM IV 必须 12 字节" }
        require(tagBytes.size == 16) { "GCM tag 必须 16 字节" }
        require(ctBytes.isNotEmpty()) { "ciphertext 不能为空" }

        val (key, aad) = deriveKeyAndAad(privateKey, ephPub, pairingId, deviceNonce)
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, ivBytes))
            cipher.updateAAD(aad)
            // JCA GCM 要求 ciphertext 与 16B tag 拼接后一起 doFinal
            val plainBytes = cipher.doFinal(ctBytes + tagBytes)
            try {
                val token = String(plainBytes, Charsets.UTF_8)
                if (!token.startsWith("pfd_") || token.length != 52 || !token.substring(4).matches(Regex("[0-9a-f]{48}"))) {
                    throw IllegalStateException("解密结果不是合法 52 字符 pfd_ 设备令牌")
                }
                return token
            } finally {
                plainBytes.fill(0)
            }
        } finally {
            key.fill(0)
            aad.fill(0)
        }
    }

    /**
     * 测试/交叉验证用内部确定性加密（与 Node sealTokenEnvelope 参数一一对应，可注入固定 ephPriv 与 iv）。
     * 公开 API 保持仅有 F12 规定的 4 个方法，本方法声明为 internal。
     */
    internal fun sealTokenEnvelopeDeterministic(
        tokenPlain: String,
        clientPubKeyB64url: String,
        pairingId: String,
        deviceNonce: String,
        ephPrivKeyBytes: ByteArray,
        ivBytes: ByteArray
    ): TokenEnvelopeDto {
        require(ephPrivKeyBytes.size == 32) { "ephPrivKeyBytes 必须 32 字节" }
        require(ivBytes.size == 12) { "ivBytes 必须 12 字节" }
        val params = ecParameterSpec()
        val d = BigInteger(1, ephPrivKeyBytes)
        require(d > BigInteger.ZERO && d < (params.curve.field as java.security.spec.ECFieldFp).p) { "私钥标量超出范围" }
        val ephPriv: PrivateKey = KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(d, params))
        val pubPoint = scalarMultiplyBase(d, params)
        val pubB64 = encodeUncompressedPublicKeyFromPoint(pubPoint)

        val clientPub = decodeUncompressedPublicKey(clientPubKeyB64url)
        val (key, aad) = deriveKeyAndAad(ephPriv, clientPub, pairingId, deviceNonce)
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, ivBytes))
            cipher.updateAAD(aad)
            val all = cipher.doFinal(tokenPlain.toByteArray(Charsets.UTF_8))
            val ct = all.copyOfRange(0, all.size - 16)
            val tag = all.copyOfRange(all.size - 16, all.size)
            return TokenEnvelopeDto(
                v = 1,
                alg = TOKEN_ENVELOPE_ALG,
                ephPubKey = pubB64,
                iv = b64EncodeUrl(ivBytes),
                ciphertext = b64EncodeUrl(ct),
                tag = b64EncodeUrl(tag),
                expiresAt = 0L
            )
        } finally {
            key.fill(0)
        }
    }

    private fun encodeUncompressedPublicKeyFromPoint(pt: ECPoint): String {
        val x = toFixed32(pt.affineX)
        val y = toFixed32(pt.affineY)
        val raw = ByteArray(65)
        raw[0] = 0x04
        System.arraycopy(x, 0, raw, 1, 32)
        System.arraycopy(y, 0, raw, 33, 32)
        return b64EncodeUrl(raw)
    }

    /** 纯 BigInteger 仿射坐标点乘（仅内部确定性测试 helper 用于由固定私钥推导公钥）。 */
    private fun scalarMultiplyBase(k: BigInteger, params: ECParameterSpec): ECPoint {
        val p = (params.curve.field as java.security.spec.ECFieldFp).p
        val a = params.curve.a.mod(p)
        fun add(p1: ECPoint, p2: ECPoint): ECPoint {
            if (p1 === ECPoint.POINT_INFINITY) return p2
            if (p2 === ECPoint.POINT_INFINITY) return p1
            if (p1.affineX == p2.affineX) {
                if ((p1.affineY.add(p2.affineY)).mod(p).signum() == 0) return ECPoint.POINT_INFINITY
            }
            val slope = if (p1 == p2) {
                p1.affineX.pow(2).multiply(BigInteger.valueOf(3)).add(a)
                    .multiply(p1.affineY.multiply(BigInteger.valueOf(2)).modInverse(p)).mod(p)
            } else {
                p2.affineY.subtract(p1.affineY)
                    .multiply(p2.affineX.subtract(p1.affineX).mod(p).modInverse(p)).mod(p)
            }
            val x3 = slope.pow(2).subtract(p1.affineX).subtract(p2.affineX).mod(p)
            val y3 = slope.multiply(p1.affineX.subtract(x3)).subtract(p1.affineY).mod(p)
            return ECPoint(x3, y3)
        }
        var result = ECPoint.POINT_INFINITY
        var addend: ECPoint = params.generator
        val bits = k.bitLength()
        for (i in 0 until bits) {
            if (k.testBit(i)) result = add(result, addend)
            addend = add(addend, addend)
        }
        return result
    }
}
