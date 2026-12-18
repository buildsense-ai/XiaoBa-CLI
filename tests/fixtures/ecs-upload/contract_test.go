// Run from the paired cats-company checkout with go test /path/to/contract_test.go.
package ecsupload_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/openchat/openchat/server"
)

// Only the ECS storage transport and chat publish are simulated. The CLI uploader
// and both HTTP handlers use the paired checkouts, including the extension policy.
func TestECSChatArchive(t *testing.T) {
	_, file, _, _ := runtime.Caller(0)
	cli := filepath.Clean(filepath.Join(filepath.Dir(file), "../../.."))
	dir := t.TempDir()
	input := bytes.Repeat([]byte{0, 1, 0, 0, 1}, 600001)
	if fixture := os.Getenv("XIAOBA_ECS_TEST_BIN"); fixture != "" {
		var err error
		input, err = os.ReadFile(fixture)
		if err != nil {
			t.Fatal(err)
		}
	}
	source := filepath.Join(dir, "primes.unsupported")
	if err := os.WriteFile(source, input, 0600); err != nil {
		t.Fatal(err)
	}
	h := server.NewUploadHandler(filepath.Join(dir, "uploads"), "/uploads")
	mux := http.NewServeMux()
	mux.HandleFunc("/api/upload", h.HandleUpload)
	mux.HandleFunc("/uploads/", h.HandleServeFile)
	s := httptest.NewServer(mux)
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	output := filepath.Join(dir, "received.zip")
	cmd := exec.CommandContext(ctx, "node", "--require", "tsx/cjs", "-e", exercise, s.URL, source, output)
	cmd.Dir = cli
	cmd.Env = append(os.Environ(), "XIAOBA_USER_DATA_DIR="+dir, "TMPDIR="+dir, "TEMP="+dir, "TMP="+dir)
	logs, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("CLI: %v\n%s", err, logs)
	}
	z, err := zip.OpenReader(output)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	if len(z.File) != 1 || z.File[0].Name != "primes.unsupported" || z.File[0].UncompressedSize64 != uint64(len(input)) {
		t.Fatal("unexpected archive entries or size")
	}
	f, err := z.File[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	got, err := io.ReadAll(io.LimitReader(f, int64(len(input))+1))
	if err != nil || !bytes.Equal(got, input) {
		t.Fatalf("archive data mismatch: %v", err)
	}
	t.Logf("direct .unsupported rejected; uploaded ZIP round trip: %d bytes, sha256=%x", len(got), sha256.Sum256(got))
}

const exercise = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { uploadCatsLocalFile } = require('./src/catscompany/upload.ts');
const { withEcsReceipt, deliverEcsArtifact } = require('./src/catscompany/ecs-receipt-turn.ts');
const [origin, source, output] = process.argv.slice(1);
const bytes = fs.readFileSync(source);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const upload = filePath => uploadCatsLocalFile({ httpBaseUrl: origin, authHeader: 'test', filePath, type: 'file' });
const client = { callTool: async (tool, args) => {
  assert.equal(tool, 'catsco_compute');
  const offset = args.offset_bytes;
  const end = Math.min(offset + args.max_bytes, bytes.length);
  return { structured: { name: 'primes.unsupported', artifact_id: 'result', size: bytes.length, sha256,
    offset_bytes: offset, content_base64: bytes.subarray(offset, end).toString('base64'),
    next_offset_bytes: end < bytes.length ? end : undefined } };
} };
let sent = 0;
const channel = { sendFile: async (topic, path, name) => {
  assert.equal(topic, 'original');
  const attachment = await upload(path);
  assert.match(name, /\.zip$/i);
  assert.equal(attachment.name, name);
  assert.equal(++sent, 1);
  const url = new URL(attachment.url, origin);
  assert.equal(url.origin, origin);
  const res = await fetch(url, { redirect: 'error' });
  assert.equal(res.status, 200);
  fs.writeFileSync(output, Buffer.from(await res.arrayBuffer()));
} };
(async () => {
  await assert.rejects(upload(source), e => e.status === 400 && /file type not allowed/.test(e.message));
  const result = await withEcsReceipt({quoteId:'quote', jobId:'job', sessionKey:'session',
    topic:'original', channel, isCurrent:()=>true}, () => deliverEcsArtifact(client,
    {mode:'ecs', action:'get_artifact', quote_id:'quote', job_id:'job', artifact_id:'result', deliver_to_chat:true}));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(JSON.parse(result.content).delivered, true);
  assert.ok(result.content.includes(sha256));
  assert.equal(sent, 1);
})().catch(error => { console.error(error); process.exitCode = 1; });
`
