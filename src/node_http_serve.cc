#include "async_context_frame.h"
#include "async_wrap-inl.h"
#include "env-inl.h"
#include "llhttp.h"
#include "memory_tracker-inl.h"
#include "node.h"
#include "node_buffer.h"
#include "node_external_reference.h"
#include "stream_base-inl.h"
#include "stream_wrap.h"
#include "string_bytes.h"
#include "util-inl.h"
#include "v8.h"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace node {
namespace http_serve {

using v8::Array;
using v8::ArrayBuffer;
using v8::ArrayBufferView;
using v8::BackingStore;
using v8::BackingStoreInitializationMode;
using v8::Boolean;
using v8::Context;
using v8::Function;
using v8::FunctionCallbackInfo;
using v8::FunctionTemplate;
using v8::HandleScope;
using v8::Integer;
using v8::Isolate;
using v8::Local;
using v8::MaybeLocal;
using v8::NewStringType;
using v8::Number;
using v8::Object;
using v8::ObjectTemplate;
using v8::String;
using v8::Uint32;
using v8::Value;

constexpr size_t kReadBufferSize = 64 * 1024;
constexpr size_t kMaxBufferedInput = 64 * 1024;
constexpr size_t kMaxBufferedBody = 64 * 1024;
constexpr size_t kMaxBufferedOutput = 64 * 1024;
constexpr size_t kMaxRetainedCapacity = 16 * 1024;
constexpr size_t kMaxCopiedBody = 16 * 1024;
constexpr size_t kMaxChunkExtensionsSize = 16 * 1024;
constexpr uint64_t kLingerTimeout = 5000;

constexpr uint32_t kFlagHasDate = 1 << 0;
constexpr uint32_t kFlagClose = 1 << 1;
constexpr uint32_t kFlagTextType = 1 << 2;
constexpr uint32_t kFlagHasLength = 1 << 3;

enum class BodyMode : uint32_t { kNone, kAll, kStream };

struct StringHash {
  using is_transparent = void;
  size_t operator()(std::string_view value) const {
    return std::hash<std::string_view>{}(value);
  }
};

struct StaticRoute {
  std::string head;
  std::string body;
  bool has_date;
  bool close;
};

inline bool IsOWS(char c) {
  return c == ' ' || c == '\t';
}

inline char ToLowerASCII(char c) {
  return static_cast<unsigned char>(c - 'A') < 26 ? c | 0x20 : c;
}

bool EqualsLowercase(std::string_view value, std::string_view lowercase) {
  if (value.size() != lowercase.size()) return false;
  for (size_t i = 0; i < value.size(); i++) {
    if (ToLowerASCII(value[i]) != lowercase[i]) return false;
  }
  return true;
}

bool IsBodylessStatus(uint32_t status) {
  return status == 204 || status == 304;
}

void ReleaseCapacity(std::string* value) {
  value->clear();
  if (value->capacity() > kMaxRetainedCapacity) value->shrink_to_fit();
}

void AppendNumber(std::string* out, size_t value) {
  char digits[24];
  char* const end = digits + sizeof(digits);
  char* cursor = end;
  do {
    *--cursor = static_cast<char>('0' + value % 10);
    value /= 10;
  } while (value != 0);
  out->append(cursor, end - cursor);
}

bool StringSize(Isolate* isolate,
                Local<String> value,
                enum encoding encoding,
                size_t* size) {
  return StringBytes::Size(isolate, value, encoding).To(size);
}

void AppendString(Isolate* isolate,
                  std::string* out,
                  Local<String> value,
                  enum encoding encoding,
                  size_t size) {
  if (size == 0) return;
  const size_t offset = out->size();
  out->resize(offset + size);
  out->resize(
      offset +
      StringBytes::Write(isolate, out->data() + offset, size, value, encoding));
}

class Server;

class Connection final : public AsyncWrap, public StreamListener {
 public:
  Connection(Environment* env,
             Local<Object> object,
             Server* server,
             LibuvStreamWrap* handle);
  ~Connection() override;

  static void New(const FunctionCallbackInfo<Value>& args);
  static void Start(const FunctionCallbackInfo<Value>& args);
  static void Respond(const FunctionCallbackInfo<Value>& args);
  static void WriteHead(const FunctionCallbackInfo<Value>& args);
  static void Write(const FunctionCallbackInfo<Value>& args);
  static void End(const FunctionCallbackInfo<Value>& args);
  static void Pull(const FunctionCallbackInfo<Value>& args);
  static void TakeText(const FunctionCallbackInfo<Value>& args);
  static void TakeBytes(const FunctionCallbackInfo<Value>& args);
  static void Destroy(const FunctionCallbackInfo<Value>& args);

  uv_buf_t OnStreamAlloc(size_t suggested_size) override;
  void OnStreamRead(ssize_t nread, const uv_buf_t& buf) override;
  void OnStreamAfterWrite(WriteWrap* w, int status) override;
  void OnStreamAfterShutdown(ShutdownWrap* w, int status) override;
  void OnStreamDestroy() override;

  void Destroy();
  void CheckTimeout(uint64_t now,
                    uint64_t headers_timeout,
                    uint64_t request_timeout,
                    uint64_t keep_alive_timeout);
  bool IsIdle() const { return phase_ == Phase::kIdle && input_.empty(); }

  void MemoryInfo(MemoryTracker* tracker) const override;
  SET_MEMORY_INFO_NAME(Connection)
  SET_SELF_SIZE(Connection)

  bool IsNotIndicativeOfMemoryLeakAtExit() const override { return true; }

  ListNode<Connection> list_node_;

 private:
  enum class Phase { kIdle, kHeaders, kBody, kComplete };

  int OnMessageBegin();
  int OnUrl(const char* at, size_t length);
  int OnUrlComplete();
  int OnHeaderField(const char* at, size_t length);
  int OnHeaderFieldComplete();
  int OnHeaderValue(const char* at, size_t length);
  int OnHeaderValueComplete();
  int OnHeadersComplete();
  int OnBody(const char* at, size_t length);
  int OnMessageComplete();
  int OnChunkExtension(const char* at, size_t length);
  int OnChunkHeader();

  int Reject(uint32_t status);
  int TrackHeader(size_t length);
  bool Blocked() const;
  void Process(const char* data, size_t length);
  void AfterParse();
  void Continue();
  void Settle();
  void Dispatch();
  void FinishRequest();
  void RejectRequest(uint32_t status);
  void MaybeShutdown();
  void NotifyAbort();
  void Notify(int callback_field);
  void Flush(const char* extra = nullptr, size_t extra_length = 0);
  void AppendStaticRoute();
  void AppendHeadEnd(bool has_date, bool close);
  bool AppendHead(uint32_t status, Local<Value> headers, uint32_t flags);
  bool CanRespond() const;
  uint64_t Now() const;

  template <int (Connection::*Member)()>
  static int Call(llhttp_t* parser) {
    Connection* connection = ContainerOf(&Connection::parser_, parser);
    return (connection->*Member)();
  }

  template <int (Connection::*Member)(const char*, size_t)>
  static int DataCall(llhttp_t* parser, const char* at, size_t length) {
    Connection* connection = ContainerOf(&Connection::parser_, parser);
    return (connection->*Member)(at, length);
  }

  static const llhttp_settings_t settings;

  llhttp_t parser_;
  BaseObjectPtr<Server> server_;
  LibuvStreamWrap* handle_;
  const StaticRoute* route_ = nullptr;
  std::string url_;
  std::string headers_;
  std::string body_;
  std::string input_;
  std::string output_;
  size_t header_start_ = 0;
  size_t value_start_ = 0;
  size_t header_bytes_ = 0;
  size_t chunk_extension_bytes_ = 0;
  size_t body_bytes_ = 0;
  size_t pending_writes_ = 0;
  uint64_t since_ = 0;
  uint32_t reject_status_ = 0;
  uint32_t host_count_ = 0;
  Phase phase_ = Phase::kIdle;
  BodyMode body_mode_ = BodyMode::kNone;
  bool served_ = false;
  bool dispatched_ = false;
  bool responded_ = false;
  bool streaming_ = false;
  bool chunked_ = false;
  bool wants_drain_ = false;
  bool expect_continue_ = false;
  bool keep_alive_ = false;
  bool eof_ = false;
  bool reading_ = false;
  bool processing_ = false;
  bool finishing_ = false;
  bool lingering_ = false;
  bool shutdown_ = false;
  bool closing_ = false;
};

class Server final : public BaseObject {
 public:
  enum InternalFields {
    kOnRequest = BaseObject::kInternalFieldCount,
    kOnBody,
    kOnDrain,
    kOnAbort,
    kOnClose,
    kInternalFieldCount
  };

  Server(Environment* env, Local<Object> object) : BaseObject(env, object) {
    MakeWeak();
  }

  static void New(const FunctionCallbackInfo<Value>& args);
  static void SetRoute(const FunctionCallbackInfo<Value>& args);
  static void CheckTimeouts(const FunctionCallbackInfo<Value>& args);
  static void CloseIdle(const FunctionCallbackInfo<Value>& args);
  static void CloseAll(const FunctionCallbackInfo<Value>& args);
  static void StopKeepAlive(const FunctionCallbackInfo<Value>& args);

  const StaticRoute* FindRoute(std::string_view url) const {
    if (routes_.empty()) return nullptr;
    const auto it = routes_.find(url.substr(0, url.find('?')));
    return it == routes_.end() ? nullptr : &it->second;
  }

  void AppendStatusLine(std::string* out, uint32_t status) const {
    out->append("HTTP/1.1 ");
    AppendNumber(out, status);
    out->push_back(' ');
    const auto it = reasons_.find(status);
    if (it != reasons_.end()) out->append(it->second);
    out->append("\r\n");
  }

  void AppendDate(std::string* out);

  Local<Value> callback(int field) const {
    return object()->GetInternalField(field).As<Value>();
  }

  void MemoryInfo(MemoryTracker* tracker) const override {
    tracker->TrackFieldWithSize("read_buffer", read_buffer_.capacity());
  }
  SET_MEMORY_INFO_NAME(Server)
  SET_SELF_SIZE(Server)

  ListHead<Connection, &Connection::list_node_> connections_;
  std::unordered_map<std::string, StaticRoute, StringHash, std::equal_to<>>
      routes_;
  std::unordered_map<uint32_t, std::string> reasons_;
  std::vector<char> read_buffer_;
  std::string keep_alive_header_;
  std::string date_;
  int64_t date_seconds_ = -1;
  size_t max_header_size_ = 0;
  double max_body_size_ = 0;
  bool read_buffer_in_use_ = false;
  bool keep_alive_ = true;
};

void Server::AppendDate(std::string* out) {
  using std::chrono::days;
  using std::chrono::floor;
  using std::chrono::hh_mm_ss;
  using std::chrono::seconds;
  using std::chrono::system_clock;
  using std::chrono::weekday;
  using std::chrono::year_month_day;

  static constexpr const char* kDays[] = {
      "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
  static constexpr const char* kMonths[] = {"Jan",
                                            "Feb",
                                            "Mar",
                                            "Apr",
                                            "May",
                                            "Jun",
                                            "Jul",
                                            "Aug",
                                            "Sep",
                                            "Oct",
                                            "Nov",
                                            "Dec"};

  const auto now = floor<seconds>(system_clock::now());
  const int64_t current = now.time_since_epoch().count();
  if (current != date_seconds_) {
    const auto day = floor<days>(now);
    const year_month_day date{day};
    const hh_mm_ss<seconds> time{now - day};
    char line[64];
    const int length =
        snprintf(line,
                 sizeof(line),
                 "Date: %s, %02u %s %04d %02d:%02d:%02d GMT\r\n",
                 kDays[weekday{day}.c_encoding()],
                 static_cast<unsigned>(date.day()),
                 kMonths[static_cast<unsigned>(date.month()) - 1],
                 static_cast<int>(date.year()),
                 static_cast<int>(time.hours().count()),
                 static_cast<int>(time.minutes().count()),
                 static_cast<int>(time.seconds().count()));
    date_.assign(line, length);
    date_seconds_ = current;
  }
  out->append(date_);
}

void Server::New(const FunctionCallbackInfo<Value>& args) {
  Environment* env = Environment::GetCurrent(args);
  Isolate* isolate = env->isolate();
  Local<Context> context = env->context();
  CHECK(args.IsConstructCall());
  CHECK(args[0]->IsArray());
  CHECK(args[1]->IsUint32());
  CHECK(args[2]->IsNumber());
  CHECK(args[3]->IsString());

  Server* server = new Server(env, args.This());
  Local<Array> reasons = args[0].As<Array>();
  for (uint32_t i = 0; i + 1 < reasons->Length(); i += 2) {
    Local<Value> code;
    Local<Value> reason;
    if (!reasons->Get(context, i).ToLocal(&code) ||
        !reasons->Get(context, i + 1).ToLocal(&reason)) {
      return;
    }
    CHECK(code->IsUint32());
    server->reasons_.emplace(code.As<Uint32>()->Value(),
                             Utf8Value(isolate, reason).ToString());
  }
  server->max_header_size_ = args[1].As<Uint32>()->Value();
  server->max_body_size_ = args[2].As<Number>()->Value();
  server->keep_alive_header_ = Utf8Value(isolate, args[3]).ToString();

  for (int field = kOnRequest; field < kInternalFieldCount; field++) {
    Local<Value> callback = args[4 + field - kOnRequest];
    CHECK(callback->IsFunction());
    args.This()->SetInternalField(field, callback);
  }
}

void Server::SetRoute(const FunctionCallbackInfo<Value>& args) {
  Server* server;
  ASSIGN_OR_RETURN_UNWRAP(&server, args.This());
  Isolate* isolate = args.GetIsolate();
  CHECK(args[0]->IsString());
  CHECK(args[1]->IsUint32());
  CHECK(args[2]->IsString());
  CHECK(args[4]->IsUint32());

  const uint32_t status = args[1].As<Uint32>()->Value();
  const uint32_t flags = args[4].As<Uint32>()->Value();
  StaticRoute route;
  route.has_date = (flags & kFlagHasDate) != 0;
  route.close = (flags & kFlagClose) != 0;

  if (args[3]->IsString()) {
    size_t size;
    if (!StringSize(isolate, args[3].As<String>(), UTF8, &size)) return;
    AppendString(isolate, &route.body, args[3].As<String>(), UTF8, size);
  } else if (args[3]->IsArrayBufferView()) {
    ArrayBufferViewContents<char> contents(args[3]);
    route.body.assign(contents.data(), contents.length());
  }

  server->AppendStatusLine(&route.head, status);
  size_t size;
  if (!StringSize(isolate, args[2].As<String>(), LATIN1, &size)) return;
  AppendString(isolate, &route.head, args[2].As<String>(), LATIN1, size);
  if (!IsBodylessStatus(status)) {
    if ((flags & kFlagTextType) != 0) {
      route.head.append("Content-Type: text/plain;charset=UTF-8\r\n");
    }
    route.head.append("Content-Length: ");
    AppendNumber(&route.head, route.body.size());
    route.head.append("\r\n");
  }
  server->routes_.insert_or_assign(Utf8Value(isolate, args[0]).ToString(),
                                   std::move(route));
}

template <typename Callback>
void ForEachConnection(Server* server, Callback&& callback) {
  std::vector<BaseObjectWeakPtr<Connection>> connections;
  for (Connection* connection : server->connections_) {
    connections.emplace_back(connection);
  }
  for (const auto& connection : connections) {
    if (connection) callback(connection.get());
  }
}

void Server::CheckTimeouts(const FunctionCallbackInfo<Value>& args) {
  Server* server;
  ASSIGN_OR_RETURN_UNWRAP(&server, args.This());
  CHECK(args[0]->IsNumber());
  CHECK(args[1]->IsNumber());
  CHECK(args[2]->IsNumber());
  const uint64_t now = uv_now(server->env()->event_loop());
  const uint64_t headers_timeout =
      static_cast<uint64_t>(args[0].As<Number>()->Value());
  const uint64_t request_timeout =
      static_cast<uint64_t>(args[1].As<Number>()->Value());
  const uint64_t keep_alive_timeout =
      static_cast<uint64_t>(args[2].As<Number>()->Value());
  ForEachConnection(server, [&](Connection* connection) {
    connection->CheckTimeout(
        now, headers_timeout, request_timeout, keep_alive_timeout);
  });
}

void Server::CloseIdle(const FunctionCallbackInfo<Value>& args) {
  Server* server;
  ASSIGN_OR_RETURN_UNWRAP(&server, args.This());
  ForEachConnection(server, [](Connection* connection) {
    if (connection->IsIdle()) connection->Destroy();
  });
}

void Server::CloseAll(const FunctionCallbackInfo<Value>& args) {
  Server* server;
  ASSIGN_OR_RETURN_UNWRAP(&server, args.This());
  ForEachConnection(server,
                    [](Connection* connection) { connection->Destroy(); });
}

void Server::StopKeepAlive(const FunctionCallbackInfo<Value>& args) {
  Server* server;
  ASSIGN_OR_RETURN_UNWRAP(&server, args.This());
  server->keep_alive_ = !args[0]->IsTrue();
}

const llhttp_settings_t Connection::settings = [] {
  llhttp_settings_t settings;
  llhttp_settings_init(&settings);
  settings.on_message_begin = Call<&Connection::OnMessageBegin>;
  settings.on_url = DataCall<&Connection::OnUrl>;
  settings.on_url_complete = Call<&Connection::OnUrlComplete>;
  settings.on_header_field = DataCall<&Connection::OnHeaderField>;
  settings.on_header_field_complete = Call<&Connection::OnHeaderFieldComplete>;
  settings.on_header_value = DataCall<&Connection::OnHeaderValue>;
  settings.on_header_value_complete = Call<&Connection::OnHeaderValueComplete>;
  settings.on_headers_complete = Call<&Connection::OnHeadersComplete>;
  settings.on_body = DataCall<&Connection::OnBody>;
  settings.on_message_complete = Call<&Connection::OnMessageComplete>;
  settings.on_chunk_extension_name = DataCall<&Connection::OnChunkExtension>;
  settings.on_chunk_extension_value = DataCall<&Connection::OnChunkExtension>;
  settings.on_chunk_header = Call<&Connection::OnChunkHeader>;
  return settings;
}();

Connection::Connection(Environment* env,
                       Local<Object> object,
                       Server* server,
                       LibuvStreamWrap* handle)
    : AsyncWrap(env, object, PROVIDER_HTTPINCOMINGMESSAGE),
      server_(server),
      handle_(handle),
      since_(uv_now(env->event_loop())) {
  llhttp_init(&parser_, HTTP_REQUEST, &settings);
  server->connections_.PushBack(this);
  handle->PushStreamListener(this);
}

Connection::~Connection() {
  list_node_.Remove();
}

void Connection::MemoryInfo(MemoryTracker* tracker) const {
  tracker->TrackFieldWithSize("url", url_.capacity());
  tracker->TrackFieldWithSize("headers", headers_.capacity());
  tracker->TrackFieldWithSize("body", body_.capacity());
  tracker->TrackFieldWithSize("input", input_.capacity());
  tracker->TrackFieldWithSize("output", output_.capacity());
}

uint64_t Connection::Now() const {
  return uv_now(env()->event_loop());
}

int Connection::Reject(uint32_t status) {
  reject_status_ = status;
  return HPE_USER;
}

int Connection::TrackHeader(size_t length) {
  header_bytes_ += length;
  return header_bytes_ >= server_->max_header_size_ ? Reject(431) : 0;
}

int Connection::OnMessageBegin() {
  phase_ = Phase::kHeaders;
  since_ = Now();
  route_ = nullptr;
  url_.clear();
  ReleaseCapacity(&headers_);
  ReleaseCapacity(&body_);
  header_bytes_ = 0;
  chunk_extension_bytes_ = 0;
  body_bytes_ = 0;
  host_count_ = 0;
  body_mode_ = BodyMode::kNone;
  dispatched_ = false;
  responded_ = false;
  streaming_ = false;
  wants_drain_ = false;
  expect_continue_ = false;
  return 0;
}

int Connection::OnUrl(const char* at, size_t length) {
  url_.append(at, length);
  return TrackHeader(length);
}

int Connection::OnUrlComplete() {
  if (parser_.method == HTTP_GET || parser_.method == HTTP_HEAD) {
    route_ = server_->FindRoute(url_);
  }
  return 0;
}

int Connection::OnHeaderField(const char* at, size_t length) {
  if (phase_ != Phase::kHeaders) return TrackHeader(length);
  const size_t offset = headers_.size();
  headers_.resize(offset + length);
  char* out = headers_.data() + offset;
  for (size_t i = 0; i < length; i++) out[i] = ToLowerASCII(at[i]);
  return TrackHeader(length);
}

int Connection::OnHeaderFieldComplete() {
  if (phase_ != Phase::kHeaders) return 0;
  headers_.push_back('\n');
  value_start_ = headers_.size();
  return 0;
}

int Connection::OnHeaderValue(const char* at, size_t length) {
  if (phase_ == Phase::kHeaders) headers_.append(at, length);
  return TrackHeader(length);
}

int Connection::OnHeaderValueComplete() {
  if (phase_ != Phase::kHeaders) return 0;
  while (headers_.size() > value_start_ && IsOWS(headers_.back())) {
    headers_.pop_back();
  }

  const std::string_view block(headers_);
  const std::string_view name =
      block.substr(header_start_, value_start_ - header_start_ - 1);
  if (name == "host") {
    host_count_++;
  } else if (name == "expect") {
    if (!EqualsLowercase(block.substr(value_start_), "100-continue")) {
      return Reject(417);
    }
    expect_continue_ = parser_.http_major == 1 && parser_.http_minor >= 1;
  }

  if (route_ != nullptr) {
    headers_.resize(header_start_);
  } else {
    headers_.push_back('\n');
  }
  header_start_ = headers_.size();
  return 0;
}

int Connection::OnHeadersComplete() {
  header_start_ = 0;
  if (parser_.method == HTTP_CONNECT) return Reject(501);
  if (host_count_ > 1 || (host_count_ == 0 && parser_.http_major == 1 &&
                          parser_.http_minor >= 1)) {
    return Reject(400);
  }

  phase_ = Phase::kBody;
  parser_.upgrade = 0;
  header_bytes_ = 0;
  keep_alive_ = llhttp_should_keep_alive(&parser_) != 0;

  if ((parser_.flags & F_CONTENT_LENGTH) != 0 &&
      static_cast<double>(parser_.content_length) > server_->max_body_size_) {
    return Reject(413);
  }
  if (expect_continue_ && (parser_.flags & F_CHUNKED) == 0 &&
      parser_.content_length == 0) {
    expect_continue_ = false;
  }
  if (expect_continue_ && route_ != nullptr) {
    expect_continue_ = false;
    output_.append("HTTP/1.1 100 Continue\r\n\r\n");
  }
  return 0;
}

int Connection::OnBody(const char* at, size_t length) {
  body_bytes_ += length;
  if (static_cast<double>(body_bytes_) > server_->max_body_size_) {
    return Reject(413);
  }
  expect_continue_ = false;
  if (route_ == nullptr && !responded_) body_.append(at, length);
  return 0;
}

int Connection::OnChunkExtension(const char* at, size_t length) {
  chunk_extension_bytes_ += length;
  return chunk_extension_bytes_ > kMaxChunkExtensionsSize ? Reject(413) : 0;
}

int Connection::OnChunkHeader() {
  chunk_extension_bytes_ = 0;
  return 0;
}

int Connection::OnMessageComplete() {
  phase_ = Phase::kComplete;
  if (route_ == nullptr) return HPE_PAUSED;

  AppendStaticRoute();
  FinishRequest();
  return finishing_ || output_.size() > kMaxBufferedOutput ? HPE_PAUSED : 0;
}

void Connection::AppendHeadEnd(bool has_date, bool close) {
  if (!has_date) server_->AppendDate(&output_);
  if (close || !server_->keep_alive_) keep_alive_ = false;
  output_.append(keep_alive_ ? std::string_view(server_->keep_alive_header_)
                             : std::string_view("Connection: close\r\n"));
  output_.append("\r\n");
}

void Connection::AppendStaticRoute() {
  output_.append(route_->head);
  AppendHeadEnd(route_->has_date, route_->close);
  if (parser_.method != HTTP_HEAD) output_.append(route_->body);
  responded_ = true;
}

void Connection::FinishRequest() {
  if (!keep_alive_) finishing_ = true;
  phase_ = Phase::kIdle;
  route_ = nullptr;
  dispatched_ = false;
  served_ = true;
  since_ = Now();
}

bool Connection::Blocked() const {
  return phase_ == Phase::kComplete || pending_writes_ > 0 ||
         (phase_ == Phase::kBody && body_mode_ != BodyMode::kAll &&
          body_.size() > kMaxBufferedBody);
}

void Connection::Process(const char* data, size_t length) {
  processing_ = true;
  while (length > 0 && !closing_ && !finishing_) {
    if (Blocked()) {
      input_.append(data, length);
      break;
    }

    const llhttp_errno_t err = llhttp_execute(&parser_, data, length);
    if (err == HPE_PAUSED) {
      const char* position = llhttp_get_error_pos(&parser_);
      length -= position - data;
      data = position;
      llhttp_resume(&parser_);
    } else if (err == HPE_OK) {
      length = 0;
    } else {
      RejectRequest(reject_status_ != 0 ? reject_status_ : 400);
      break;
    }

    AfterParse();
    if (output_.size() > kMaxBufferedOutput) Flush();
  }
  processing_ = false;
  Settle();
}

void Connection::AfterParse() {
  if (route_ != nullptr) return;
  if (phase_ != Phase::kBody && phase_ != Phase::kComplete) return;

  if (!dispatched_) {
    Dispatch();
  } else if ((body_mode_ == BodyMode::kAll && phase_ == Phase::kComplete) ||
             (body_mode_ == BodyMode::kStream &&
              (phase_ == Phase::kComplete || !body_.empty()))) {
    body_mode_ = BodyMode::kNone;
    Notify(Server::kOnBody);
  }
  if (responded_ && phase_ == Phase::kComplete) FinishRequest();
}

void Connection::Continue() {
  if (processing_ || closing_) return;
  if (responded_ && phase_ == Phase::kComplete) FinishRequest();
  if (!input_.empty() && !finishing_ && !Blocked()) {
    const std::string input = std::exchange(input_, std::string());
    Process(input.data(), input.size());
    return;
  }
  Settle();
}

void Connection::Settle() {
  Flush();
  if (closing_) return;

  if (responded_ && lingering_) finishing_ = true;
  if (eof_ && !finishing_ && input_.empty()) {
    if (phase_ == Phase::kIdle) {
      finishing_ = true;
    } else if (phase_ != Phase::kComplete) {
      Destroy();
      return;
    }
  }

  if (finishing_) ReleaseCapacity(&input_);
  const bool should_read =
      !eof_ && input_.size() < kMaxBufferedInput && (!finishing_ || lingering_);
  if (should_read != reading_) {
    reading_ = should_read;
    if (should_read) {
      if (handle_->ReadStart() != 0) {
        Destroy();
        return;
      }
    } else {
      handle_->ReadStop();
    }
  }
  MaybeShutdown();
}

void Connection::Dispatch() {
  dispatched_ = true;
  Isolate* isolate = env()->isolate();

  Local<Value> argv[4];
  argv[0] = Integer::NewFromUnsigned(isolate, parser_.method);
  if (!String::NewFromOneByte(isolate,
                              reinterpret_cast<const uint8_t*>(url_.data()),
                              NewStringType::kNormal,
                              static_cast<int>(url_.size()))
           .ToLocal(&argv[1]) ||
      !String::NewFromOneByte(isolate,
                              reinterpret_cast<const uint8_t*>(headers_.data()),
                              NewStringType::kNormal,
                              static_cast<int>(headers_.size()))
           .ToLocal(&argv[2])) {
    Destroy();
    return;
  }
  argv[3] = Boolean::New(isolate, phase_ == Phase::kBody || !body_.empty());

  if (env()->async_hooks()->fields()[AsyncHooks::kInit] > 0) {
    async_context_frame::Scope scope(isolate, context_frame());
    AsyncReset(object());
  }
  USE(MakeCallback(server_->callback(Server::kOnRequest).As<Function>(),
                   arraysize(argv),
                   argv));
}

void Connection::Notify(int callback_field) {
  if (!env()->can_call_into_js()) return;
  USE(MakeCallback(
      server_->callback(callback_field).As<Function>(), 0, nullptr));
}

void Connection::NotifyAbort() {
  if (!dispatched_) return;
  dispatched_ = false;
  Notify(Server::kOnAbort);
}

void Connection::RejectRequest(uint32_t status) {
  reject_status_ = 0;
  if (responded_ || streaming_) {
    if (streaming_) {
      Destroy();
      return;
    }
  } else {
    responded_ = true;
    server_->AppendStatusLine(&output_, status);
    output_.append("Content-Length: 0\r\n");
    AppendHeadEnd(false, true);
  }
  finishing_ = true;
  lingering_ = true;
  since_ = Now();
  NotifyAbort();
}

void Connection::MaybeShutdown() {
  if (!finishing_ || shutdown_ || closing_ || streaming_ ||
      pending_writes_ > 0) {
    return;
  }
  shutdown_ = true;
  since_ = Now();
  if (handle_->Shutdown() != 0) Destroy();
}

void Connection::Destroy() {
  if (closing_) return;
  closing_ = true;
  Isolate* isolate = env()->isolate();
  HandleScope handle_scope(isolate);
  Context::Scope context_scope(env()->context());
  handle_->Close(server_->callback(Server::kOnClose));
  NotifyAbort();
}

void Connection::Flush(const char* extra, size_t extra_length) {
  if (closing_) return;
  uv_buf_t storage[2];
  size_t count = 0;
  if (!output_.empty()) {
    storage[count++] = uv_buf_init(output_.data(), output_.size());
  }
  if (extra_length > 0) {
    storage[count++] = uv_buf_init(const_cast<char*>(extra), extra_length);
  }
  if (count == 0) return;

  uv_buf_t* bufs = storage;
  int err = handle_->DoTryWrite(&bufs, &count);
  if (err == 0 && count > 0) {
    size_t total = 0;
    for (size_t i = 0; i < count; i++) total += bufs[i].len;
    std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(
        env()->isolate(),
        total,
        BackingStoreInitializationMode::kUninitialized);
    char* const base = static_cast<char*>(store->Data());
    size_t offset = 0;
    for (size_t i = 0; i < count; i++) {
      memcpy(base + offset, bufs[i].base, bufs[i].len);
      offset += bufs[i].len;
    }
    uv_buf_t buf = uv_buf_init(base, total);
    StreamWriteResult res = handle_->Write(&buf, 1, nullptr, {}, true);
    err = res.err;
    if (res.async) {
      res.wrap->SetBackingStore(std::move(store));
      pending_writes_++;
    }
  }
  ReleaseCapacity(&output_);
  if (err != 0) Destroy();
}

void Connection::CheckTimeout(uint64_t now,
                              uint64_t headers_timeout,
                              uint64_t request_timeout,
                              uint64_t keep_alive_timeout) {
  if (closing_) return;
  const auto expired = [&](uint64_t timeout) {
    return timeout > 0 && now >= since_ && now - since_ >= timeout;
  };

  if (finishing_) {
    if (shutdown_ && expired(kLingerTimeout)) Destroy();
  } else if (phase_ == Phase::kIdle) {
    if (expired(served_ ? keep_alive_timeout : headers_timeout)) Destroy();
  } else if (phase_ == Phase::kHeaders ? expired(headers_timeout)
                                       : phase_ == Phase::kBody && reading_ &&
                                             expired(request_timeout)) {
    RejectRequest(408);
    Settle();
  }
}

uv_buf_t Connection::OnStreamAlloc(size_t suggested_size) {
  if (server_->read_buffer_in_use_) {
    return uv_buf_init(Malloc(suggested_size), suggested_size);
  }
  server_->read_buffer_in_use_ = true;
  if (server_->read_buffer_.empty()) {
    server_->read_buffer_.resize(kReadBufferSize);
  }
  return uv_buf_init(server_->read_buffer_.data(), kReadBufferSize);
}

void Connection::OnStreamRead(ssize_t nread, const uv_buf_t& buf) {
  BaseObjectPtr<Server> server = server_;
  auto on_scope_leave = OnScopeLeave([&]() {
    if (buf.base == nullptr) return;
    if (buf.base == server->read_buffer_.data()) {
      server->read_buffer_in_use_ = false;
    } else {
      free(buf.base);
    }
  });

  if (closing_ || nread == 0) return;
  HandleScope handle_scope(env()->isolate());
  Context::Scope context_scope(env()->context());

  if (nread < 0) {
    eof_ = true;
    reading_ = false;
    if (nread != UV_EOF || lingering_) {
      Destroy();
    } else {
      Settle();
    }
    return;
  }
  if (finishing_) return;

  if (!input_.empty()) {
    input_.append(buf.base, nread);
    Settle();
    return;
  }
  Process(buf.base, nread);
}

void Connection::OnStreamAfterWrite(WriteWrap* w, int status) {
  pending_writes_--;
  if (closing_) return;
  HandleScope handle_scope(env()->isolate());
  Context::Scope context_scope(env()->context());
  if (status < 0) {
    Destroy();
    return;
  }
  if (pending_writes_ > 0) return;
  if (wants_drain_) {
    wants_drain_ = false;
    Notify(Server::kOnDrain);
  }
  Continue();
}

void Connection::OnStreamAfterShutdown(ShutdownWrap* w, int status) {
  if (closing_ || (status == 0 && lingering_ && !eof_)) return;
  Destroy();
}

void Connection::OnStreamDestroy() {
  delete this;
}

bool Connection::CanRespond() const {
  return dispatched_ && !responded_ && !streaming_ && !closing_ && !finishing_;
}

bool Connection::AppendHead(uint32_t status,
                            Local<Value> headers,
                            uint32_t flags) {
  Isolate* isolate = env()->isolate();
  server_->AppendStatusLine(&output_, status);
  size_t size;
  if (!StringSize(isolate, headers.As<String>(), LATIN1, &size)) return false;
  AppendString(isolate, &output_, headers.As<String>(), LATIN1, size);
  if ((flags & kFlagTextType) != 0 && !IsBodylessStatus(status)) {
    output_.append("Content-Type: text/plain;charset=UTF-8\r\n");
  }
  if (expect_continue_ && phase_ == Phase::kBody) {
    keep_alive_ = false;
    lingering_ = true;
  }
  return true;
}

void Connection::New(const FunctionCallbackInfo<Value>& args) {
  Environment* env = Environment::GetCurrent(args);
  CHECK(args.IsConstructCall());
  CHECK(args[0]->IsObject());
  CHECK(args[1]->IsObject());
  Server* server;
  ASSIGN_OR_RETURN_UNWRAP(&server, args[0]);
  new Connection(env,
                 args.This(),
                 server,
                 LibuvStreamWrap::From(env, args[1].As<Object>()));
}

void Connection::Start(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  connection->Settle();
}

void Connection::Respond(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  if (!connection->CanRespond()) return;
  Isolate* isolate = args.GetIsolate();
  CHECK(args[0]->IsUint32());
  CHECK(args[1]->IsString());
  CHECK(args[3]->IsUint32());

  const uint32_t status = args[0].As<Uint32>()->Value();
  const uint32_t flags = args[3].As<Uint32>()->Value();
  std::string* const output = &connection->output_;
  if (!connection->AppendHead(status, args[1], flags)) {
    connection->Destroy();
    return;
  }

  const bool send_body =
      connection->parser_.method != HTTP_HEAD && !IsBodylessStatus(status);
  const auto append_length = [&](size_t length) {
    if (!IsBodylessStatus(status) && (flags & kFlagHasLength) == 0) {
      output->append("Content-Length: ");
      AppendNumber(output, length);
      output->append("\r\n");
    }
    connection->AppendHeadEnd((flags & kFlagHasDate) != 0,
                              (flags & kFlagClose) != 0);
  };

  connection->responded_ = true;
  if (args[2]->IsString()) {
    size_t size;
    if (!StringSize(isolate, args[2].As<String>(), UTF8, &size)) {
      connection->Destroy();
      return;
    }
    append_length(size);
    if (send_body) {
      AppendString(isolate, output, args[2].As<String>(), UTF8, size);
    }
  } else if (args[2]->IsArrayBufferView()) {
    ArrayBufferViewContents<char> contents(args[2]);
    append_length(contents.length());
    if (send_body) {
      if (contents.length() <= kMaxCopiedBody) {
        output->append(contents.data(), contents.length());
      } else {
        connection->Flush(contents.data(), contents.length());
      }
    }
  } else {
    append_length(0);
  }
  ReleaseCapacity(&connection->body_);
  connection->Continue();
}

void Connection::WriteHead(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  if (!connection->CanRespond()) return;
  CHECK(args[0]->IsUint32());
  CHECK(args[1]->IsString());
  CHECK(args[2]->IsUint32());

  const uint32_t status = args[0].As<Uint32>()->Value();
  const uint32_t flags = args[2].As<Uint32>()->Value();
  if (!connection->AppendHead(status, args[1], flags)) {
    connection->Destroy();
    return;
  }

  const bool send_body =
      connection->parser_.method != HTTP_HEAD && !IsBodylessStatus(status);
  connection->chunked_ = connection->parser_.http_major == 1 &&
                         connection->parser_.http_minor >= 1;
  if (!IsBodylessStatus(status)) {
    if (connection->chunked_) {
      connection->output_.append("Transfer-Encoding: chunked\r\n");
    } else {
      connection->keep_alive_ = false;
    }
  }
  connection->AppendHeadEnd((flags & kFlagHasDate) != 0,
                            (flags & kFlagClose) != 0);
  if (send_body) {
    connection->streaming_ = true;
  } else {
    connection->responded_ = true;
    ReleaseCapacity(&connection->body_);
  }
  connection->Continue();
}

void Connection::Write(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  args.GetReturnValue().Set(true);
  if (!connection->streaming_ || connection->closing_) return;
  Isolate* isolate = args.GetIsolate();
  std::string* const output = &connection->output_;

  const auto append_size = [&](size_t size) {
    if (!connection->chunked_) return;
    char line[24];
    output->append(line, snprintf(line, sizeof(line), "%zx\r\n", size));
  };

  if (args[0]->IsString()) {
    size_t size;
    if (!StringSize(isolate, args[0].As<String>(), UTF8, &size)) return;
    if (size == 0) return;
    append_size(size);
    AppendString(isolate, output, args[0].As<String>(), UTF8, size);
  } else {
    CHECK(args[0]->IsArrayBufferView());
    ArrayBufferViewContents<char> contents(args[0]);
    if (contents.length() == 0) return;
    append_size(contents.length());
    if (contents.length() <= kMaxCopiedBody) {
      output->append(contents.data(), contents.length());
    } else {
      connection->Flush(contents.data(), contents.length());
    }
  }
  if (connection->chunked_) output->append("\r\n");
  connection->Flush();
  if (!connection->closing_ && connection->pending_writes_ > 0) {
    connection->wants_drain_ = true;
    args.GetReturnValue().Set(false);
  }
}

void Connection::End(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  if (!connection->streaming_ || connection->closing_) return;
  if (connection->chunked_) connection->output_.append("0\r\n\r\n");
  connection->streaming_ = false;
  connection->responded_ = true;
  ReleaseCapacity(&connection->body_);
  connection->Continue();
}

void Connection::Pull(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  CHECK(args[0]->IsUint32());
  if (connection->phase_ == Phase::kComplete) {
    args.GetReturnValue().Set(true);
    return;
  }
  args.GetReturnValue().Set(false);
  if (connection->closing_) return;
  connection->body_mode_ = static_cast<BodyMode>(args[0].As<Uint32>()->Value());
  if (connection->expect_continue_) {
    connection->expect_continue_ = false;
    connection->output_.append("HTTP/1.1 100 Continue\r\n\r\n");
    connection->Flush();
  }
  if (connection->body_mode_ == BodyMode::kAll) {
    connection->Continue();
    args.GetReturnValue().Set(connection->phase_ == Phase::kComplete);
  }
}

void Connection::TakeText(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  std::string_view body(connection->body_);
  if (body.starts_with("\xEF\xBB\xBF")) body.remove_prefix(3);
  Local<Value> text;
  if (StringBytes::Encode(args.GetIsolate(), body.data(), body.size(), UTF8)
          .ToLocal(&text)) {
    args.GetReturnValue().Set(text);
  }
  ReleaseCapacity(&connection->body_);
}

void Connection::TakeBytes(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  Local<Object> bytes;
  const std::string body = std::exchange(connection->body_, std::string());
  if (Buffer::Copy(connection->env(), body.data(), body.size())
          .ToLocal(&bytes)) {
    args.GetReturnValue().Set(bytes);
  }
  if (!body.empty()) connection->Continue();
}

void Connection::Destroy(const FunctionCallbackInfo<Value>& args) {
  Connection* connection;
  ASSIGN_OR_RETURN_UNWRAP(&connection, args.This());
  connection->Destroy();
}

void CreatePerIsolateProperties(IsolateData* isolate_data,
                                Local<ObjectTemplate> target) {
  Isolate* isolate = isolate_data->isolate();

  Local<FunctionTemplate> server = NewFunctionTemplate(isolate, Server::New);
  server->InstanceTemplate()->SetInternalFieldCount(
      Server::kInternalFieldCount);
  SetProtoMethod(isolate, server, "setRoute", Server::SetRoute);
  SetProtoMethod(isolate, server, "checkTimeouts", Server::CheckTimeouts);
  SetProtoMethod(isolate, server, "closeIdle", Server::CloseIdle);
  SetProtoMethod(isolate, server, "closeAll", Server::CloseAll);
  SetProtoMethod(isolate, server, "stopKeepAlive", Server::StopKeepAlive);
  SetConstructorFunction(isolate, target, "Server", server);

  Local<FunctionTemplate> connection =
      NewFunctionTemplate(isolate, Connection::New);
  connection->InstanceTemplate()->SetInternalFieldCount(
      Connection::kInternalFieldCount);
  connection->Inherit(AsyncWrap::GetConstructorTemplate(isolate_data));
  SetProtoMethod(isolate, connection, "start", Connection::Start);
  SetProtoMethod(isolate, connection, "respond", Connection::Respond);
  SetProtoMethod(isolate, connection, "writeHead", Connection::WriteHead);
  SetProtoMethod(isolate, connection, "write", Connection::Write);
  SetProtoMethod(isolate, connection, "end", Connection::End);
  SetProtoMethod(isolate, connection, "pull", Connection::Pull);
  SetProtoMethod(isolate, connection, "takeText", Connection::TakeText);
  SetProtoMethod(isolate, connection, "takeBytes", Connection::TakeBytes);
  SetProtoMethod(isolate, connection, "destroy", Connection::Destroy);
  SetConstructorFunction(isolate, target, "Connection", connection);

#define V(name, value)                                                         \
  target->Set(                                                                 \
      FIXED_ONE_BYTE_STRING(isolate, name),                                    \
      Integer::NewFromUnsigned(isolate, static_cast<uint32_t>(value)));
  V("kFlagHasDate", kFlagHasDate)
  V("kFlagClose", kFlagClose)
  V("kFlagTextType", kFlagTextType)
  V("kFlagHasLength", kFlagHasLength)
  V("kBodyAll", BodyMode::kAll)
  V("kBodyStream", BodyMode::kStream)
#undef V
}

void CreatePerContextProperties(Local<Object> target,
                                Local<Value> unused,
                                Local<Context> context,
                                void* priv) {}

void RegisterExternalReferences(ExternalReferenceRegistry* registry) {
  registry->Register(Server::New);
  registry->Register(Server::SetRoute);
  registry->Register(Server::CheckTimeouts);
  registry->Register(Server::CloseIdle);
  registry->Register(Server::CloseAll);
  registry->Register(Server::StopKeepAlive);
  registry->Register(Connection::New);
  registry->Register(Connection::Start);
  registry->Register(Connection::Respond);
  registry->Register(Connection::WriteHead);
  registry->Register(Connection::Write);
  registry->Register(Connection::End);
  registry->Register(Connection::Pull);
  registry->Register(Connection::TakeText);
  registry->Register(Connection::TakeBytes);
  registry->Register(static_cast<void (*)(const FunctionCallbackInfo<Value>&)>(
      Connection::Destroy));
}

}  // namespace http_serve
}  // namespace node

NODE_BINDING_CONTEXT_AWARE_INTERNAL(
    http_serve, node::http_serve::CreatePerContextProperties)
NODE_BINDING_PER_ISOLATE_INIT(http_serve,
                              node::http_serve::CreatePerIsolateProperties)
NODE_BINDING_EXTERNAL_REFERENCE(http_serve,
                                node::http_serve::RegisterExternalReferences)
