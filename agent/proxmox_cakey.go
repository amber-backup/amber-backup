package main

import (
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
)

// caKeyID is the sha256 hex of the public key (DER SubjectPublicKeyInfo) of
// the first certificate in a PEM file, "" when there is none. PVE re-issues
// its root CA with the same key (a new validity, e.g. on an upgrade): the
// file's hash changes then, this id does not.
func caKeyID(pemData []byte) string {
	for rest := pemData; ; {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return ""
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return ""
		}
		sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
		return hex.EncodeToString(sum[:])
	}
}
