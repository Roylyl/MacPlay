#pragma once
#include <algorithm>
#include <cmath>
struct MPScrollGesture {
 double x=0.5,y=0.5;bool active=false;
 static double clamp(double v){return std::clamp(v,0.0,1.0);}
 bool begin(double px,double py){if(px<0||px>1||py<0||py>1)return false;x=px;y=py;active=true;return true;}
 void move(double dx,double dy){if(active){x=clamp(x+dx);y=clamp(y+dy);}}
 void scroll(double dx,double dy,double width,double height){if(width>0&&height>0)move(dx/width,dy/height);}
 void end(){active=false;}
};

// Precise scroll values are points. Conventional wheels report lines.
// Keep fractional motion only within the same gesture, axis and direction.
class MPWheelAccumulator {
 double remainder = 0;
 double lastTime = 0;
 bool started = false;
 bool horizontalAxis = false;
 bool preciseUnit = false;

public:
 void reset() { remainder = 0; started = false; }

 int read(double x, double y, bool precise, double time,
          bool reverseVertical, bool reverseHorizontal) {
  if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(time)) {
   reset();
   return 0;
  }
  constexpr double step = 100;
  const bool horizontal = std::abs(x) > std::abs(y);
  const bool reversed = horizontal ? reverseHorizontal : reverseVertical;
  double delta = (horizontal ? x : y) * (precise ? 1 : step / 3);
  if (reversed) delta = -delta;
  if (delta == 0) return 0;
  if (!started || horizontal != horizontalAxis || precise != preciseUnit ||
      time - lastTime > 0.22 || time < lastTime ||
      std::signbit(remainder) != std::signbit(delta)) remainder = 0;
  started = true;
  horizontalAxis = horizontal;
  preciseUnit = precise;
  lastTime = time;
  remainder += delta;
  const double steps = std::trunc(remainder / step);
  if (!std::isfinite(steps) || std::abs(steps) > 384) {
   reset();
   return 0;
  }
  remainder -= steps * step;
  return static_cast<int>(steps);
 }
};
