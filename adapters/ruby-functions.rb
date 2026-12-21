#!/usr/bin/env ruby
# frozen_string_literal: true

# Panel runtime host — Ruby raw function adapter.
#
# Runs a Vercel-style api/*.rb directory on WEBrick, so Vercel Ruby functions
# work on the runtime host:
#
#   api/index.rb        -> /api (and /api/index)
#   api/hello.rb        -> /api/hello
#   api/users/[id].rb   -> /api/users/:id
#
# Each file defines Handler as one of:
#   Handler = Proc.new do |request, response|
#     response.status = 200
#     response['Content-Type'] = 'text/plain'
#     response.body = 'Hello'
#   end
#   class Handler < WEBrick::HTTPServlet::AbstractServlet
#     def do_GET(request, response) ... end
#   end

require 'webrick'
require 'json'

API_DIR = File.join(Dir.pwd, 'api')

unless Dir.exist?(API_DIR)
  warn 'No api/ directory found. Add .rb handler files under api/.'
  exit 1
end

files = Dir.glob(File.join(API_DIR, '**', '*.rb')).sort
if files.empty?
  warn 'No Ruby functions found in api/. Add .rb handler files under api/.'
  exit 1
end

Routes = Struct.new(:regexp, :file, :dynamic)

def build_route_pattern(route)
  pattern = route.split('/').map do |seg|
    if seg =~ /\A\[\[\.\.\.(.+)\]\]\z/
      '(?:/(.*))?'
    elsif seg =~ /\A\[\.\.\.(.+)\]\z/
      '/(.*)'
    elsif seg =~ /\A\[(.+)\]\z/
      '/([^/]+)'
    else
      '/' + Regexp.escape(seg)
    end
  end.join
  Regexp.new("\\A#{pattern}/?\\z")
end

routes = []
files.each do |file|
  rel = file.sub(/\A#{Regexp.escape(API_DIR)}\/?/, '').sub(/\.rb\z/, '')
  segs = rel.split('/')
  variants = []
  if segs.last == 'index'
    dir = segs[0...-1]
    variants << (dir.empty? ? 'api' : (['api'] + dir).join('/'))
    variants << (['api'] + segs).join('/')
  else
    variants << (['api'] + segs).join('/')
  end
  variants.uniq.each do |route|
    routes << Routes.new(build_route_pattern(route), file, route.include?('['))
  end
end
routes.sort_by! { |r| r.dynamic ? 1 : 0 }

handler_cache = {}

class RouterServlet < WEBrick::HTTPServlet::AbstractServlet
  def initialize(server, routes, cache)
    super(server, nil)
    @routes = routes
    @cache = cache
  end

  def service(req, res)
    route = @routes.find { |r| r.regexp.match?(req.path) }
    unless route
      res.status = 404
      res['Content-Type'] = 'application/json; charset=utf-8'
      res.body = JSON.generate({ error: 'Function not found' })
      return
    end

    begin
      handler = (@cache[route.file] ||= begin
        mod = Module.new
        mod.module_eval(File.read(route.file), route.file)
        mod.const_get(:Handler)
      end)

      if handler.is_a?(Proc)
        handler.call(req, res)
      elsif handler.is_a?(Class)
        instance = handler.new(@server, nil)
        instance.service(req, res)
      elsif handler.respond_to?(:call)
        handler.call(req, res)
      else
        raise 'Handler must be a Proc or a class'
      end
    rescue StandardError => e
      warn "[ruby-functions] #{e.class}: #{e.message}"
      warn e.backtrace.first(6).join("\n") if e.backtrace
      res.status = 500
      res['Content-Type'] = 'application/json; charset=utf-8'
      res.body = JSON.generate({ error: 'Function failed' })
    end
  end
end

port = Integer(ENV['PORT'] || '3000')
server = WEBrick::HTTPServer.new(
  Port: port,
  BindAddress: '0.0.0.0',
  Logger: WEBrick::Log.new($stderr, WEBrick::Log::WARN),
  AccessLog: []
)
server.mount('/', RouterServlet, routes, handler_cache)

%w[INT TERM].each do |sig|
  trap(sig) { server.shutdown }
end

puts "Ruby functions listening on 0.0.0.0:#{port} (#{routes.length} routes)"
server.start
